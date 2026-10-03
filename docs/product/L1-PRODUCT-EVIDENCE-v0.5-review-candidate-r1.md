# runx v0.5 — L1 Product Evidence Review Candidate R1

**Status:** R1 REVIEW CANDIDATE / MEASURED  
**Product:** Resource Efficiency & Artifact Locality  
**Controller:** runx Issue #137  
**R1 repair:** runx Issue #153  
**R0 review:** runx Issue #139 (`PASS_R0_FOR_L1`)  
**Measurement task:** runx Issue #147 (`PASS`)  
**Exact measured evidence commit:** `233f27e3796aa18c3ec6c1d6e21614c0b94c8bcc`  
**Raw evidence root at that commit:** `verify/v0.5-l1-resource-efficiency/`  
**Product Freeze:** NOT GRANTED

## 0. Provenance and authority

This R1 evidence artifact is a Product-stage materialization of the completed L1 measurement. It does not replace or rewrite the provenance of the real-host measurement.

The authoritative measurement identity is exactly:

```text
MEASURED_HEAD=233f27e3796aa18c3ec6c1d6e21614c0b94c8bcc
RAW_EVIDENCE=verify/v0.5-l1-resource-efficiency/EVIDENCE.md
L1_MEASUREMENT_RESULT=PASS
OPPORTUNITY_CLASS=PROVEN_BOUNDED_VALUE
```

At that commit, the raw evidence includes the measurement ledger, per-step results/logs, fixtures and reproduction scripts referenced by `EVIDENCE.md`. This R1 document summarizes those measured facts for Product review without claiming that the raw evidence originated on this Product branch.

The reviewed R0 Product HEAD was:

```text
f5a3909b29cbb5faf088d917f234ba2f2011fd54
```

Issue #153 verified PR #138 still pointed at that exact R0 HEAD before this repair began; therefore this R1 is a bounded successor repair rather than an overwrite of an independently advanced candidate.

## 1. L1 result

```text
L1_MEASUREMENT_RESULT=PASS
OPPORTUNITY_CLASS=PROVEN_BOUNDED_VALUE
OCI=MEASURED
NODE=MEASURED
PYTHON=MEASURED
NATIVE_CACHE_COUNTERFACTUAL=MEASURED
TOTAL_PHYSICAL_STORAGE_LEDGER=MEASURED
NEGATIVE_COUNTERCASE=MEASURED
NB_P0_SCOPE_01=EVIDENCE_SUPPORTS_NARROWING
```

The measured Product opportunity is not broad same-worker caching. It is concentrated in the bounded lane:

```text
cross-worker / replacement-worker / cold-cache
+ demand-driven
+ shared immutable artifact reuse
+ explicit byte/storage accounting
```

The same-worker warm lane is explicitly counter-evidence: native mechanisms already eliminate at least 99.9% of repeated artifact-body transfer across the measured OCI, npm and pip workloads.

## 2. Measured workload summary

| Dimension | OCI / BuildKit | npm ecosystem | PyPI / pip-compatible |
| --- | --- | --- | --- |
| Cold artifact-body evidence | 94,070,065 B bodies in the measured cold build, with additional metadata/control traffic | 2,638,147 B tarball bodies; 3.04 MB total cold rx | 5,845,655 B cached response bodies; 6.67 MB total cold rx |
| Same-worker warm network | 621–6,255 B rx | 720–1,708 B rx | 720–978 B rx |
| Replacement-worker / cold-cache behavior | full re-fetch; measured worker B ≈109.7 MB rx | full re-fetch; ≈3.0 MB rx | full re-fetch; ≈6.5 MB rx |
| Native physical storage | BuildKit/image storage already shares layers within worker | npm native cache retains content-addressed bodies | pip native HTTP cache retains reusable responses |
| Offline warm behavior | succeeds only when no mutable frontend reference requires upstream re-resolution; mutable reference failure was measured | succeeds from native cache | succeeds from native cache |
| runx-managed cache bytes on measured path | 0 | 0 | 0 |

These numbers are summaries only. Reviewers must use the exact measured commit and `verify/v0.5-l1-resource-efficiency/EVIDENCE.md` for the full ledger and raw-reference chain.

## 3. Native-cache counterfactual

### 3.1 Same-worker warm reuse is already solved materially by native mechanisms

Across all three measured ecosystems, warm repeated execution on the same worker removed at least 99.9% of repeated artifact-body transfer.

Therefore R1 does **not** admit a Product claim that runx needs a second same-worker cache layer for material artifact-body savings.

For the same-worker warm lane, the Product posture is:

```text
NATIVE_MECHANISM=AUTHORITATIVE_FOR_LOCAL_REUSE
RUNX_DUPLICATE_CACHE_LAYER=NOT_JUSTIFIED_BY_L1
RUNX_P0_VALUE_CLAIM=NONE_FOR_SAME_WORKER_BODY_RETRANSFER
```

runx may still observe policy, accounting and failure truth where appropriate, but Product value must not be manufactured by duplicating native stores.

### 3.2 Replacement-worker / cold-cache reuse remains a measured gap

Fresh isolated workers re-fetched the same immutable artifact sets:

- OCI: approximately 110 MB total rx in the replacement-worker cold build;
- npm: approximately 3.0 MB total rx;
- pip: approximately 6.5 MB total rx.

This repeated cold-lane transfer is the measured basis for a bounded runx Product responsibility around shared immutable reuse across worker-local cache boundaries.

The measurement demonstrates execution-substrate replacement-worker locality; it does not claim that v0.4 already provides runx control-plane-driven cross-host placement.

## 4. Anti-amplification evidence

A Resource Efficiency mechanism is not successful merely because it reports a cache hit. L1 measured concrete counter-cases where an additional cache layer can add cost or duplicate an already-efficient native store.

### 4.1 pnpm shared store

The measured pnpm counter-case served a second identical project with approximately 12.19 MB logical reuse while adding **0 physical bytes** to the shared store.

Product implication: a runx cache that copies the same package bodies into another same-worker store would increase physical storage without measured body-transfer benefit.

### 4.2 OCI layer sharing

The measured OCI sibling workload reused a single physical layer set within the worker.

Product implication: runx must not create redundant same-worker OCI copies merely to claim ownership of a cache layer.

### 4.3 Tiny dependency workload

The measured tiny-package counter-case retained roughly 162–166 KB of cache to avoid only about 4 KB of artifact bodies.

Product implication: cache-hit rate or logical-byte reuse alone is insufficient. P0 success requires explicit external-byte and total-physical-storage accounting.

## 5. Immutable/offline correctness evidence

The measurement found that warm npm and pip installs can succeed fully offline using their native caches.

For OCI, a warm build failed offline when a mutable Dockerfile frontend reference required upstream re-resolution, while a warm path without that mutable lookup succeeded.

Product implication:

> Shared/offline-safe reusable artifacts require immutable or otherwise verifiable identity. A mutable upstream reference must not be treated as proof of immutable offline-safe reuse.

This is a Product correctness requirement only. The L1 result does not prescribe a BuildKit implementation, cache topology, registry design, digest-pinning workflow or other L2 mechanism.

## 6. Evidence-admitted ecosystem boundary

The only ecosystem lanes admitted by completed L1 evidence are:

- OCI / BuildKit artifact and runtime reuse;
- npm ecosystem dependency artifacts;
- PyPI / pip-compatible dependency artifacts.

The following remain unmeasured and provisional:

- Go modules;
- Cargo / crates.io-compatible artifacts;
- Maven / Gradle-compatible artifacts.

They are outside frozen P0 unless a later evidence gate measures them and a successor Product decision explicitly admits them.

Accordingly:

```text
NB_P0_SCOPE_01=CLOSED_BY_NARROWING
```

## 7. Product value statement after L1

The evidence supports a bounded Product claim:

> When a runx workload lands on replacement capacity or another worker whose native cache is cold, runx may have material value in coordinating demand-driven reuse of safely shareable immutable OCI/npm/PyPI artifacts across worker-local cache boundaries, provided the mechanism reduces total external artifact bytes without increasing total physical storage disproportionately.

The evidence does **not** support these broader claims:

- that same-worker native caches are materially insufficient;
- that all five FastDev dependency ecosystems belong in P0;
- that a second runx-managed cache/store is inherently beneficial;
- that popularity-driven prefetch is justified;
- that cache-hit percentage alone proves Product value;
- that mutable references are offline-safe immutable identities.

## 8. Required Product acceptance accounting

Any later architecture/implementation proposal derived from this Product candidate must preserve measurable Product truth for at least:

```text
origin metadata/control bytes
origin artifact-body bytes
native/local cache bytes
shared reuse bytes
total physical retained bytes
logical reused bytes
eviction/re-fetch bytes
```

A P0 benefit claim is acceptable only when it can distinguish avoided external bytes from newly retained physical bytes.

Product success must be evaluated across the relevant storage layers, not only the runx-owned layer.

## 9. FastDev evidence implication

L1 does not justify preserving FastDev feature breadth as runx P0.

Measured evidence supports only proxy/routing/cache concepts that directly serve the bounded cross-worker shared-reuse lane while preserving package-manager/build authority.

It does not support:

- a new same-worker local-cache-management Product surface where native mechanisms already suffice;
- Popular Index / predictive prefetch in P0;
- automatic admission of Go/Cargo/Maven;
- FastDev archival before the existing capability-disposition gate is satisfied.

## 10. Deferred and non-interference boundaries

This evidence does not authorize:

- DomainHarness;
- AI Runtime;
- LLM diagnosis;
- autonomous remediation;
- v0.6 Service/Ingress scope;
- modification or reopening of v0.4 Product scope;
- L2;
- Task DAG;
- implementation;
- FastDev archival;
- Product Freeze.

## 11. R1 evidence terminal

```text
PRODUCT_STAGE=R1_REVIEW_CANDIDATE
L1_MEASUREMENT_RESULT=PASS
L1_EVIDENCE_HEAD=233f27e3796aa18c3ec6c1d6e21614c0b94c8bcc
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
