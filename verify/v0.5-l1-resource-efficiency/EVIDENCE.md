# runx v0.5 — L1 Resource Efficiency Measurement Evidence (Issue #147)

**Task:** #147 — measure Resource Efficiency baseline and native-cache counterfactual
**Product controller:** #137 · **Fresh review:** #139 (`PASS_R0_FOR_L1`, NB-P0-SCOPE-01) · **Draft PR:** #138
**Reviewed R0 HEAD:** `f5a3909b29cbb5faf088d917f234ba2f2011fd54` (verified unchanged at measurement time — no authority drift)
**Measurement branch:** `l1/v0.5-resource-efficiency-measurement`

## 0. Method and truthfulness rules

- All workloads run against real upstreams (docker.io, registry.npmjs.org, pypi.org) on the real build host; no simulated bytes.
- Network bytes are Linux-interface counters (`/sys/class/net/eth0/statistics/{rx,tx}_bytes`) sampled inside the workload container (or the docker:dind worker container) immediately before/after the measured command. rx includes TLS framing and HTTP headers; artifact-body bytes are decomposed separately from content-addressed cache stores / registry manifests as noted per workload.
- Durations are container-side wall clock around the measured command only (container start/pull excluded).
- Isolation: OCI runs inside measurement-owned `docker:dind` containers (own image store + BuildKit cache); npm/pip caches are measurement-owned Docker volumes (`runx-l1-*`). No host or unrelated user caches were cleared. All measurement containers/volumes were deleted after capture.
- "Worker A / worker B" = two fully isolated dind instances / two independent cache volumes. This truthfully demonstrates same-worker vs replacement-worker cache locality at the execution-substrate level. It does **not** demonstrate runx control-plane-driven cross-host placement (v0.4 cloud lanes are not exercisable on this host); no cross-host claims are made.
- runx substrate binding: v0.4 RT002 (TASK-DAG-v0.4) binds Dockerfile builds to a BuildKit/buildx backend; node-agent `runtime.ts` materializes runtimes by digest against the worker-local Docker store ("hot layers on the node image are cache only"). These measurements therefore use `docker build` (BuildKit) and worker-local Docker/npm/pip caches — exactly the cache surfaces current runx workloads experience.
- Current runx-managed cache on measured paths: `packages/storage/src/cache.ts` (CacheManager, shared_public/tenant scopes) has **no consumers** outside the storage package (grep-verified at measured HEAD); it is not wired into Dockerfile builds or dependency installs. runx shared-cache / tenant-cache bytes on the measured paths are therefore **0 / not present**, reported truthfully rather than NOT_MEASURED.
- Raw evidence: `results/*.json|log|txt` (one JSON per measured step), `fixtures/` (inputs), `scripts/` (reproduction). Reproduce: `bash scripts/w1-oci.sh; bash scripts/w1b-oci-offline-replacement.sh; bash scripts/w2-node.sh; bash scripts/w3-python.sh; bash scripts/w4-countercase.sh`.

Environment: Windows 11 host, Docker Desktop engine 29.7.2, buildx v0.36.1, host node v26.8.1/npm 11.19.0; images pinned by digest (`results/environment.json`, `scripts/lib.sh`). Measured 2026-10-02 UTC.

## 1. W1 — OCI/Dockerfile workload with repeated immutable layers

Fixture: `fixtures/oci/Dockerfile.app` — `node:22-bookworm-slim` pinned by digest + two deterministic incompressible RUN layers (16 MiB + 8 MiB) + COPY. `Dockerfile.sibling` shares the base image and both immutable layers, differing only in the final COPY.

| Step | Duration | rx bytes | Notes |
| --- | ---: | ---: | --- |
| cold build, worker A (fresh dind) | 62,623 ms | 106,025,601 | includes base pull + frontend |
| warm build ×3, worker A | 3,939 / 2,849 / 2,755 ms | 6,255 / 687 / 621 | BuildKit cache hit |
| sibling build, worker A | 3,385 ms | 753 | base + both RUN layers shared |
| rebuild after `builder prune -af` (base image retained) | 21,842 ms | 16,327,293 | RUN layers re-executed; ≈ frontend image re-pull (14,277,824 body) + manifests |
| rebuild after full `system prune -af` | 46,635 ms | 109,637,478 | full base+frontend re-pull |
| cold build, replacement worker B (fresh dind) | 53,699 ms | 109,692,964 | full re-fetch; nothing carries over |
| offline warm build, `# syntax=docker/dockerfile:1` | **FAIL** (exit 1, 31,301 ms) | 0 | BuildKit re-resolves the mutable frontend tag against auth.docker.io |
| offline warm build, no `# syntax=` directive | 2,044 ms | 0 | succeeds fully from local image+cache |
| offline `docker pull` of absent image | **FAIL** (exit 1, 990 ms) | 0 | truthful failure |

Origin byte decomposition (cold): artifact bodies from registry manifests = base 79,792,241 (5 layers) + `docker/dockerfile:1` frontend 14,277,824 (1 layer) = **94,070,065 body bytes**; the remaining ≈ 11.9 MB of rx is metadata/manifests/TLS/registry control (~11%). Evidence: `results/oci-base-layer-bytes.json`, `results/oci-frontend-layer-bytes.json`.

Physical storage ledger (worker A, `docker system df` / `buildx du`):

- after cold build: image 376,413,825 bytes; BuildKit cache 419.5 MB total of which 376.4 MB **shared** with the image and 43.13 MB private → total retained ≈ **419.5 MB**, native dedupe already in effect;
- after sibling build: 2 images listed, total image size still **376.4 MB** (shared layers counted once; sibling adds only its tiny COPY layer) — OCI layer dedupe across workloads measured directly.

## 2. W2 — Node workload (npm ci, lockfile-pinned)

Fixture: `fixtures/node/package.json` + `package-lock.json` (lockfileVersion 3, 65 dependencies incl. fastify 5.2.0). Cache volume mounted at `/root/.npm`.

| Step | Duration | rx bytes | npm cache bytes after |
| --- | ---: | ---: | ---: |
| cold, worker A (empty cache) | 4,308 ms | 3,043,902 | 3,230,303 |
| warm ×3, worker A | 3,420 / 3,466 / 3,225 ms | 1,708 / 720 / 720 | ~3.25 MB (flat) |
| cold, replacement worker B (fresh volume) | 5,244 ms | 2,986,943 | 3,230,304 |
| re-fetch after eviction (volume deleted) | 4,759 ms | 3,002,046 | 3,230,305 |
| offline cold (network none) | **FAIL** (exit 1, 71,479 ms after retries; npm "Exit handler never called") | 0 | — |
| offline warm, `npm ci --offline` | 3,691 ms | 0 | 3,241,029 |
| offline warm, default flags | 4,214 ms | 0 | succeeds from cache without explicit flag |

Origin byte decomposition: cacache `content-v2` = **2,638,147 bytes** — exact tarball bodies (content-addressed by the same sha512 integrity as the lockfile); `index-v5` 548,547; logs 52,779 (`results/npm-cache-composition.json`). Cold rx (3,043,902) − bodies (2,638,147) ≈ 0.41 MB metadata/control+TLS (~13%).

Duplicate-artifact incidence: identical 3.0 MB re-downloaded on worker B and after eviction — 3 full transfers of the same immutable set across cold lanes; 0.00 MB on warm lanes.

## 3. W3 — Python workload (pip, pinned requirements)

Fixture: `fixtures/python/requirements.txt` (15 packages, fully pinned; resolved/frozen inside `python:3.13-slim`@digest). Cache volume at `/root/.cache/pip`.

| Step | Duration | rx bytes | pip cache bytes after |
| --- | ---: | ---: | ---: |
| cold, worker A | 12,649 ms | 6,669,577 | 5,845,655 |
| warm ×3, worker A | 6,624 / 7,124 / 6,369 ms | 978 / 720 / 720 | 5,845,655 (flat) |
| cold, replacement worker B | 13,744 ms | 6,532,025 | 5,845,747 |
| re-fetch after eviction | 15,377 ms | 6,593,898 | 5,845,717 |
| offline cold | **FAIL** (exit 1, 10,539 ms; DNS resolution failure, truthful) | 0 | — |
| offline warm (network none) | 10,815 ms | 0 | succeeds entirely from pip's HTTP cache (all 15 wheels + metadata "Using cached") |

Origin byte decomposition: pip cache is 100% `http-v2` response bodies = **5,845,655 bytes** ≈ wheel bodies + `.metadata` responses (`results/python-cache-composition.json`); cold rx 6,669,577 − cache-stored bodies ≈ 0.82 MB control/TLS overhead (~12%).

Notable correction to naive expectation: pip 26's HTTP cache covers **both** wheel bodies and simple-index/metadata responses, so warm installs — even fully offline — succeed without any index access. pip's native cache is a stronger counterfactual than assumed.

## 4. W4 — counter-cases (native cache already sufficient / negative value)

### CC1 — pnpm content-addressed store with hardlinks

Two projects with the identical dependency set (65 deps) sharing one pnpm store (`results/cc1-pnpm-project*.json`, `cc1-p*-store-bytes.txt`, `cc1-p*-nodemod-logical.txt`):

- after project 1: store **11,556,683** physical bytes; node_modules logical 12,192,731;
- after project 2: store **unchanged at 11,556,683**; second node_modules adds another 12,192,731 logical bytes;
- project 2 rx = 2,504,972 — registry metadata only (fresh resolution), **zero artifact bodies re-fetched**; install time 4,584 ms ≈ cold 4,997 ms.

Logical reused bytes 12.19 MB; physical amplification for the second copy **0 bytes**. An additional runx-managed cache layer on top of this lane would duplicate exactly what the native store already dedupes — pure disk amplification.

### CC2 — tiny-package install (is-odd@3.0.1)

- cold: 2,118 ms, rx 374,064 (of which the actual tarballs are ~4 KB; ~370 KB is registry metadata);
- warm ×2: 1,693 / 948 ms, rx 348 / 238; native cache retains ~162–166 KB to avoid re-fetching ~4 KB of bodies.

Cache retention exceeds the bytes it saves by ~40×; duration saved ≈ 0.4–1.2 s dominated by npm startup, not transfer. For small-dependency workloads the caching question is metadata chatter, not artifact bodies.

### CC3 — OCI sibling layer sharing (from W1)

Sibling Dockerfile reuses base + both immutable RUN layers: +753 rx bytes, and total image storage stays at one physical copy (376.4 MB for 2 images). Native OCI dedupe already removes cross-workload duplication on a worker.

## 5. Required-measurement ledger (L1 §7 contract)

| Metric | OCI | Node | Python |
| --- | --- | --- | --- |
| origin metadata/control bytes | ≈ 11.9 MB (rx − bodies, incl. TLS) | ≈ 0.41 MB | ≈ 0.82 MB |
| origin artifact-body bytes, cold | 94,070,065 | 2,638,147 | 5,845,655 |
| origin bytes, repeated warm run | 621–6,255 | 720–1,708 | 720–978 |
| local/native cache bytes (physical) | 419.5 MB BuildKit+image (376.4 MB shared) | 3,251,761 | 5,845,717 |
| runx shared-cache bytes | 0 — not wired on measured paths | 0 | 0 |
| runx tenant-cache bytes | 0 — not wired | 0 | 0 |
| total physical retained bytes | ≈ 419.5 MB (1 image + cache) | ≈ 3.25 MB | ≈ 5.85 MB |
| logical reused bytes (warm run) | ≈ 94.07 MB bodies avoided | ≈ 2.64 MB avoided | ≈ 5.85 MB avoided |
| duplicate artifact incidence | 2× full base+frontend transfer across workers A/B; 0 duplicate layers within a worker | 3× full set across cold lanes (A, B, post-eviction) | 3× full set across cold lanes |
| cold preparation duration | 62.6 s / 53.7 s (B) | 4.3 s / 5.2 s (B) | 12.6 s / 13.7 s (B) |
| warm preparation duration | 2.8–3.9 s | 3.2–3.5 s | 6.4–7.1 s |
| re-fetch after controlled eviction | 16.3 MB (cache-only eviction) / 109.6 MB (full) | 3.00 MB | 6.59 MB |
| upstream-unavailability behavior | warm OK without `# syntax=` mutable tag; FAILS with mutable frontend tag; pull of absent image fails truthfully | cold FAILS; warm succeeds (`--offline` and default) | cold FAILS; warm succeeds fully from HTTP cache |

## 6. Counterfactual verdict (per L1 §4–§5)

1. **Same-worker repeated execution: native caches already eliminate ≥ 99.9% of artifact-body re-transfer** (warm rx ≤ 6.3 KB vs 3–110 MB cold) across all three measured ecosystems. There is no material residual waste for a runx-managed cache to capture on this lane; L1 §5 counter-hypotheses 1 and 2 are **materially true for the same-worker lane**.
2. **Upstream unavailability: npm and pip native caches already provide full warm-lane resilience** (offline warm installs succeed). OCI warm builds survive offline **unless** a mutable `# syntax=` frontend tag forces registry re-resolution — an operational/pinning concern, not a new cache layer.
3. **The only measured lane with real repeated waste is replacement-worker / cold-cache execution**: full re-fetch of 3.0 MB (npm), 6.6 MB (pip), ~110 MB (OCI build incl. base image + frontend) per fresh worker. This is the sole place a runx-coordinated **shared** immutable cache could add value beyond native mechanisms.
4. **Amplification risk is real**: pnpm's store already dedupes physical bytes across projects (CC1); BuildKit shares layers across images (CC3). A runx cache duplicating these stores would add physical bytes, not remove them. Any v0.5 design must reuse/delegate these native stores rather than copy them (PRD P7).
5. **Duration savings from warm caches are modest for package installs** (npm 4.3→3.3 s; pip 12.6→6.6 s) but large for OCI builds (62.6→2.8 s). Network transfer is not the dominant same-worker cost for small/medium dependency sets.

## 7. Classification and NB-P0-SCOPE-01

```text
OPPORTUNITY_CLASS=PROVEN_BOUNDED_VALUE
```

Bounded because the measured value is concentrated in exactly one lane — **cross-worker / cold-cache demand-driven shared reuse of immutable artifacts** — while the broad same-worker caching space implied by R0 is already covered by native mechanisms. Not `WORKLOAD_SPECIFIC`: the same pattern reproduced consistently across OCI, npm and pip. Not `PROVEN_HIGH_VALUE`: measured per-event waste is moderate (single-digit MB for typical JS/Python dependency sets; ~110 MB for an OCI build), and the largest component (OCI base images) is already delegable to commodity registry/mirror machinery per PRD P7.

**NB-P0-SCOPE-01 → EVIDENCE_SUPPORTS_NARROWING.** Only npm and PyPI (plus OCI/BuildKit) were measured. npm and PyPI show identical counterfactual structure (content-addressed native caches, offline-capable warm lanes, full re-fetch on replacement workers). Go/Cargo/Maven were not measured and must remain provisional; the evidence gives no basis to admit five ecosystems to P0. R1 should admit only evidence-supported ecosystems (npm, PyPI, OCI) and keep Go/Cargo/Maven out of frozen P0 until measured.

**Scope implications for the Controller (successor Product repair, not applied here):**

- Re-center P0 on the replacement-worker/shared-cache lane with honest byte accounting (PRD P4 ledger), not same-worker acceleration.
- Treat native store delegation (BuildKit, npm cacache, pip HTTP cache, pnpm store) as the default same-worker mechanism; a runx layer must not duplicate their physical bytes.
- Add an operational requirement candidate: pin Dockerfile frontend (`# syntax=`) and base images by digest so warm builds survive upstream unavailability — measured failure mode, zero new machinery.
- Keep Popular Index/prefetch out of P0 (no evidence of demand-prediction value; CC2 shows metadata, not bodies, dominates small workloads).
- Go/Cargo/Maven stay provisional pending measurement.

## 8. Honesty notes / limitations

- rx_bytes include TLS/HTTP framing; body-byte decompositions are stated per workload from content-addressed stores or registry manifests, so the metadata/control figures are upper bounds.
- Timings are single-host (Docker Desktop on Windows, Hyper-V VM); absolute durations vary by host/network, but the byte figures and the cold-vs-warm structure are host-independent.
- Replacement-worker results demonstrate cache non-locality between isolated Docker environments; they do not exercise runx control-plane placement (no cloud credentials used, per task boundaries).
- npm offline-cold failure surfaced an npm-internal error message ("Exit handler never called") after retries — the failure is truthful (exit 1) but npm's error reporting for this case is poor; recorded as an observation, not a runx defect.
