# #107 Architecture boundary evidence

Outcome: **PASS / KEEP with production adaptation required**. This is an isolated Research Demo for #106, not production code, cloud validation, an independent review or Release PASS.

Baseline: `dcfc61b41d4c36f98926cf589b6fa0e47d9ad127` (Frozen Product PRD blob `9daa112560c7d93c8c8610a3823ce3bfa001c92c`). Tested source: **`b2ad5ea2113dc97494550f92451ae5c132462325`**. Later report/evidence commits change no probe source. Branch: `codex/research-v04-l2-boundaries`; allowed scope: `research/v0.4/l2-boundaries/**`.

## Reproduce and inspect

At the tested source, with Docker Desktop Linux engine, Python on the host and the named images available:

```powershell
python research/v0.4/l2-boundaries/probe.py --output <new-absolute-output-directory>
```

The harness starts uniquely named temporary networks, registry, BuildKit and nested Docker daemon. The nested daemon is privileged but has no host filesystem or Docker socket mount and exposes only its own Unix socket. HTTP/insecure-registry configuration belongs only to these private test instances. Normal Docker configuration/default builder is not changed. Cleanup addresses only the resources the probe created; it does not prune caches/images. Use trusted local test capacity.

Run 5 exited 0; `evidence/run5/result.json` binds commands/exit codes, exact source, dependencies and 14 aggregate checks. H2 has 12 assertions, H3 has 11, H4 has 7 and H1 has 5: **35 substantive assertions**. Expected nonzero negative commands are accepted only with their stated oracle; they are not hidden failures. Inspect `H1.json` through `H4.json`, per-command output, metadata and packet readbacks.

| Hypothesis | Real boundary and positive oracle | Negative/failure oracle | Selection |
|---|---|---|---|
| H1 | Real Buildx target/ARG/context/ignore, registry manifest publication, cold pull by exact digest in an independent daemon; alpha/source bytes match | Changed input changes digest; missing COPY input fails with no result metadata; nonexistent digest cannot materialize | KEEP configured backend + published immutable reference; ADAPT authenticated production transport/tenant journal |
| H2 | Real Linux PAX bytes and manifest restore directories, binary files, executable mode and symlinks | Corrupt digest/wrong Environment, traversal/absolute/duplicate/link-ancestor members and FIFO rejected; external link target not copied | KEEP bounded manifest/archive candidate; ADAPT quotas and production storage/codec contract |
| H3 | Real Node SQLite + local file/directory fsync; child SIGKILL with open transaction; reopen retains old current, then new current survives reopen | Execution/save exclusion, failed artifact no release, stale generation/CAS, orphan artifact and late token cannot regress current | KEEP artifact-before-pointer + short fenced transaction; ADAPT production Store/OSS/operation handling |
| H4 | Real OCI client shares holder namespace inode; preinstalled nft allows approved HTTP; packet counters observed | Unapproved port and metadata blocked, rule cut blocks previously allowed traffic, missing holder cannot launch on default bridge | KEEP typed namespace target mechanism; ADAPT complete N001 compiler/proxy/budget/watchdog before production admission |

H1 published digest: `sha256:4aff3a04de8987787aa1905d7f84f34ac18e9d4d951204b15b0e92e651739ea1`; changed ARG digest: `sha256:f0c5c159ca3974cf011288d0488ce8ae8957a01cc76751724f164fec7bf6dbde`. No mutable-tag execution or local builder cache was used for the replacement runtime oracle.

## Validation Tuple and provenance

- Profile: architecture-demo/local-real-Linux-boundaries; requested and actual source both `b2ad5ea2113dc97494550f92451ae5c132462325`; harness exit 0; started `2026-10-01T19:00:48.853675+00:00`.
- Docker Desktop 4.89.0 (238018), engine 29.7.2, Linux/amd64, kernel `6.18.40.1-microsoft-standard-WSL2`; buildx `v0.36.1-desktop.1` at `83d819cf8237b52ef45a2a9857eeb83a7b10977f`; Node `v24.21.0`, Python `3.12.14` inside probes.
- Exact image IDs are in `result.json.dependencies`; registry `a3d8aaa...`, nested daemon `7dcdfc4...`, local nft-capable worker `20833bb...`. The latter is an existing locally cached prerequisite, not a claim of reproducible distribution/bootstrap.
- Builder bootstrap output records `moby/buildkit:buildx-stable-1`. Postflight local image inspection returned `sha256:cec9f139f45e93c5c69c60f8b07cfad9f43f4ef6b6a6cd917527fea5ff2e3dea`; the running builder image ID/version was not inspected before cleanup. This postflight observation is not substituted for an exact running dependency identity. H1 mechanisms have direct command/result evidence, with this dependency-provenance limitation.
- Exported Docker inspect logs retain identity/platform/network fields and omit irrelevant configuration/environment fields. `original-inventory.json` records original run files; `SHA256SUMS.json` hashes the exported files. Sanitized logs are explicitly transformed evidence; the two inventories are not interchangeable.

## Failure history

| Run/source | Actual result | Resolution |
|---|---|---|
| 1 / `0ddd525a77a5d14face7b1001333c5ed8c33e61c` | FAIL: nft grammar in initial multiline fixture | Correct fixture syntax |
| 2 / `fcada240a171375075496e464652fc21e0d75dbb` | FAIL: Windows CRLF transport rejected by Linux nft | Emit LF rule bytes explicitly |
| 3 / `3044f98dd606ac83afec0967e860a015bcb5f7dd` | H2/H3/H4 PASS; H1 FAIL: default builder localhost IPv6 registry timeout | No READY result; investigate transport |
| 4 / `952b99099898b75f2296d86a8bb51f2e54729130` | H2/H3/H4 PASS; H1 FAIL: default builder loopback/HTTPS registry refusal | Isolated builder+registry network and independent daemon |
| 5 / `b2ad5ea2113dc97494550f92451ae5c132462325` | H1/H2/H3/H4 PASS | Retain mechanism, adapt production boundaries |

All five runs remain available. Earlier source SHAs receive no retrospective PASS. The transport failures show why build success alone is insufficient for READY publication; they do not justify modifying the frozen Product.

## What this does not prove

No production Environment domain, Scheduler extraction, Agent Gateway adaptation, authenticated tenant/RBAC route, Job/revision reuse, Web UI customer journey, provider allocation/release, OSS semantics, power-loss durability, OCI hard-gate N001 completeness or cloud/bootstrap/deployment behavior was executed. H3 provider is a counted fake; descriptor strings there are transaction fixtures, not real archive hashes. H2 separately checks real content integrity. H4's minimal nft probe is not the production policy compiler, proxy/budget/class/DNS/watchdog oracle. Process death is not power loss. No hostile Dockerfile containment, HA, full rootfs/memory snapshot or cross-incarnation exactly-once guarantee follows.

KEEP/ADAPT supports an L2 candidate, not automatic L2 freeze. Production integration must preserve all frozen v0.3 ownership/side-effect/network contracts and execute affected real tuples at its own exact candidate. No research code is merged into the integration branch.
