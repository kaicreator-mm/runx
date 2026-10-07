# Task DAG — runx v0.5 Resource Efficiency & Artifact Locality

Status: **FROZEN TASK DAG CHECKPOINT**  
Candidate: `DAG-v0.5-R0`  
Canonical Issue candidate: `#165` comment `5972465581`  
Canonical candidate SHA-256: `0594c44f51457c4bf61adb14e7fea2e57ac4d530285c27d4f9da5a6555912757`  
Fresh successor review: `#167` → `PASS_FOR_TASK_DAG_FREEZE`  
Frozen PRD blob: `43e4b685799aa2f6088101ba259c23c2562f5be9`  
Frozen L2 blob: `a5d2ccff33ca15e1564b7cc42666cccb86368830`  
Pinned standard: `kaicreator-mm/ai-development-standard@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

This repository checkpoint preserves the reviewed DAG semantics and is subordinate to the exact canonical Issue candidate above. If this document and the canonical candidate disagree, the canonical candidate/review binding controls and the discrepancy requires Controller repair before execution.

## Frozen Inputs

- Product Freeze: #156 `PASS`.
- L2 Freeze: #164 `PASS`.
- L2 Freeze record: `docs/implementation/v0.5/L2-FREEZE-v0.5.md`.
- Integration branch: `version/v0.5.0`.
- v0.5 root: `0306ea16549ac1497969f3fcff88de885c6ffdc0` from then-live v0.4 integration line.
- Current forward-sync rule: `REQUIRED_BEFORE_FIRST_V05_IMPLEMENTATION_MERGE`.
- At DAG Freeze, live `version/v0.4.0` had advanced beyond the v0.5 root; therefore `FORWARD_SYNC_STATE=DELTA_PENDING_GATE`.
- No Builder execution, implementation merge, Release Qualification, or FastDev archival is authorized by this checkpoint.

## Decomposition rationale

The DAG keeps the Frozen L2 shared contract as one serial foundation, then opens only write-set-separated lanes. Storage is split into catalog/schema/publication authority and reusable-object/accounting/eviction mechanics because schema/migration ownership is a serial data-integrity concern while storage mechanics are independently reviewable after schema stabilization. Network policy, OCI/BuildKit, npm, PyPI, telemetry aggregation, and validation preparation may progress independently after the shared contracts stabilize, but none owns shared contracts or central composition.

Protocol tasks own protocol-local seams only. `T-010` is the sole central composition owner. `T-011` proves the converged exact baseline. `T-012` is final real-host/cross-worker evidence and may not repair source.

## Planning DAG

| Task | Issue | Lane | Depends On | Parallel | Risk | Input / Reference | Output | Acceptance | Model | Required Validation | Review Policy | Code Baseline | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `T-001` Shared reusable-artifact contracts | `#TBD` | L0 contracts | — | NO | H | Frozen L2 §§4,8,11,12,14; `packages/contracts/**` | Versioned typed contracts for ecosystem/object kind, source authority, integrity evidence, sharing scope/tenant binding, reuse verdict/reason, accounting event envelope, disabled/no-op behavior | Source+scope survive canonicalization; digest equality never crosses authorization scope; tenant-private requires tenant; invalid/mutable/unverified identities fail closed; event shapes exclude credentials; v0.4 callers remain valid | High | Contract/schema positive+negative tests; v0.4 compatibility compile/tests | required | independent | TODO |
| `T-002` Reuse catalog schema & publication authority | `#TBD` | L1 storage-catalog | `T-001` | YES | H | T-001; L2 §§3,9,11,12; bounded control-plane persistence | Single-owner catalog/state/schema/migration for identity→disposable object reference, size, verification/admission state, scope and publication metadata | One migration owner; atomic/fenced publication; tenant/private rows cannot alias public entitlement; rollback/currentness explicit; durable Product state untouched | High | Migration upgrade/reopen/rollback; concurrent publication/conflict; scope isolation | required | independent | TODO |
| `T-003` Shared reuse object store, accounting & eviction core | `#TBD` | L1 storage-core | `T-002` | YES | H | T-001/T-002; L2 §§9,12; `packages/storage/**` | Disposable immutable body storage, scoped namespace operations, streaming admission/read, physical-byte accounting, quotas/pressure/eviction, in-flight safety | Verified body before admission; exact scoped lookup; truthful retained/shared/refetch bytes; bounded pressure eviction; in-flight safety; durable namespaces never deleted | High | Atomic admission, corrupt rejection, quota/pressure, in-flight eviction, restart/accounting consistency, durable-state non-deletion | required | independent | TODO |
| `T-004` Reuse policy + Network/origin decision integration | `#TBD` | L2 network-policy | `T-001` | YES | H | T-001; L2 §§8,10,11; existing Network authority | Reuse/origin decision module consuming existing Network verdicts, source-equivalence config and byte-budget attribution | Native/shared/origin/bypass/failure state machine preserved; origin denial never broadens egress; auth failure cannot be routed around; exact-origin fallback only when policy allows; equivalent sources pre-authorized | High | Hit/miss/outage/denial/auth/integrity/mutable-reference/budget policy matrix | required | independent | TODO |
| `T-005` OCI / BuildKit delegation seam | `#TBD` | L3 oci-buildkit | `T-001` | YES | H | T-001; L2 §§5,8,10,14; node-agent/runtime/build/provider seams | OCI registry/native-runtime + BuildKit external-cache integration while RuntimeRevision and BuildKit cache identity stay distinct | Digest/source/scope preserved; same-worker native hit avoids mandatory second store; cold/replacement-worker may consume safe shared object; authorized fallback only; disabled path v0.4-equivalent | High | OCI/BuildKit component fixtures; cold-worker, digest mismatch, outage/fallback, native anti-amplification | required | independent | TODO |
| `T-006` npm-compatible relay adapter | `#TBD` | L4 npm | `T-001` | YES | H | T-001; L2 §§6,8,10,11,14 | npm metadata/tarball relay seam + operation-scoped config; npm/pnpm/yarn remain resolver/store authority | Metadata resolution preserved; exact SRI gates shared admission; private registry isolation; no cross-source substitution; native store first same-worker | High | npm/pnpm/yarn metadata/body, SRI mismatch, private registry, cold-worker hit, miss/origin fallback, anti-amplification | required | independent | TODO |
| `T-007` PyPI / pip-compatible relay adapter | `#TBD` | L5 pypi | `T-001` | YES | H | T-001; L2 §§7,8,10,11,14 | PyPI Simple/index + wheel/sdist relay seam; pip/uv remain resolver/cache authority | Simple/index semantics preserved; exact file hash verified; unsafe/no-hash content not promoted; private index isolation; npm assumptions excluded | High | pip/uv Simple/index, wheel/sdist hash, private index, cold-worker hit, mismatch rejection, unsafe-no-hash non-promotion, fallback | required | independent | TODO |
| `T-008` Resource-efficiency telemetry aggregation | `#TBD` | L6 telemetry | `T-001` | YES | M | T-001; Product acceptance dimensions; L2 §§9,12 | Machine-readable aggregation for path/reason, metadata/body/shared bytes, physical-retained bytes, bypass/evict/refetch/security reasons | Missing native measurement is `not_measured`; tenant/private data redacted; origin metadata/body separated; events sanitized and attributable | High | Aggregation/redaction + accounting reconciliation fixtures | required | independent | TODO |
| `T-009` Critical-journey fixtures & validation harness preparation | `#TBD` | L7 validation-prep | `T-001` | YES | M | T-001; L2 §§17,22 | Deterministic fixtures, scenario orchestration and evidence schema for OCI/npm/PyPI/native/private/outage/no-safe-source/pressure/negative-value/disabled journeys | Exact positive/negative/failure oracles; explicit proven/not-proven; no Product/L2/source repair; real-host execution remains NOT_RUN | Low | Harness self-tests and fixture determinism | recommended | independent | TODO |
| `T-010` Control-plane + node-agent multi-protocol composition convergence | `#TBD` | convergence-wiring | `T-003,T-004,T-005,T-006,T-007,T-008` | NO | H | Completed lane outputs; L2 §22 | Single-owner central registration/config/composition for catalog/storage, Network verdicts, OCI/npm/PyPI and telemetry | Schema applied once; bounded adapters; missing/disabled shared subsystem degrades to valid v0.4 path; no authority duplication; clean build/typecheck/regressions | High | Cross-package integration, config/capability fail-closed, disabled/no-op regression, multi-protocol smoke | required | independent | TODO |
| `T-011` Converged exact-baseline integration proof | `#TBD` | integration-validation | `T-009,T-010` | NO | H | T-009 harness + T-010 exact integrated SHA; Frozen Product critical journeys | Exact candidate evidence set across all admitted protocols and negative semantics; no hidden source repair | Native non-amplification; OCI/npm/PyPI cold-worker reuse; private isolation; poison rejection; outage→authorized origin; no-safe-source truthful failure; pressure/eviction; negative-value bypass; disabled/no-op | High | Full affected automated suite + integrated scenario matrix on one exact SHA/tree | required | independent | TODO |
| `T-012` Final real-host / cross-worker validation | `#TBD` | final-validation | `T-011` | NO | H | T-011 exact integrated candidate; L2 §17; authorized real hosts/workers | Fresh real-host/cross-worker validation report bound to exact SHA/tree/environment | Lower public-origin artifact-body bytes on safe cold/replacement reuse; no same-worker duplication; private/integrity/fallback/failure/pressure economics measured; physical bytes truthful; no source repair | High | Real replacement-worker/cold-cache positive + negative runs, byte/storage evidence and environment identity | required | independent | TODO |

## Lane Summary

| Lane | Tasks | Entry prerequisites | Shared write-set / authority constraints | Converges at |
|---|---|---|---|---|
| L0 contracts | T-001 | Frozen Product + Frozen L2 + authoritative v0.5 line | Sole shared reusable identity/scope/verdict/reason/event owner | all consumer lanes |
| L1 storage-catalog | T-002 | T-001 | Sole catalog/schema/migration owner | T-003, then T-010 |
| L1 storage-core | T-003 | T-002 | storage mechanics only; no schema invention | T-010 |
| L2 network-policy | T-004 | T-001 | existing Network authority preserved | T-010 |
| L3 OCI/BuildKit | T-005 | T-001 | protocol/runtime/build seam only | T-010 |
| L4 npm | T-006 | T-001 | npm-only seam | T-010 |
| L5 PyPI | T-007 | T-001 | PyPI-only seam | T-010 |
| L6 telemetry | T-008 | T-001 | aggregation/redaction; schema remains T-001-owned | T-010 |
| L7 validation-prep | T-009 | T-001 | fixtures/harness only; no source repair | T-011 |
| convergence-wiring | T-010 | T-003,T-004,T-005,T-006,T-007,T-008 | sole central composition owner | T-011 |
| integration-validation | T-011 | T-009,T-010 | one exact integrated baseline | T-012 |
| final-validation | T-012 | T-011 | fresh real-host evidence only | Version Closure |

## Maximum safe parallelism

After `T-001` completes, the following are safe independent roots:

`T-002`, `T-004`, `T-005`, `T-006`, `T-007`, `T-008`, `T-009`.

`T-003` becomes eligible immediately after `T-002`; there is no artificial wave barrier.

Mandatory serial/convergence points are shared-contract stabilization, catalog/schema single ownership, central control-plane/node-agent wiring, exact-baseline multi-protocol integration, and final real-host validation.

## Model / L3 Reference planning

- High model: shared contracts, schema/migration, Storage integrity, Network/security, OCI identity, npm/PyPI private/integrity boundaries, central convergence, integration/final validation.
- Low model only for bounded deterministic `T-009` validation-prep.
- L3 Reference Pack / Task Pack is required for `T-001,T-002,T-003,T-004,T-005,T-006,T-007,T-009,T-010,T-011,T-012` using `Tests → Contract → Core Implementation → Failure Handling → Reference`.
- `T-008` remains High model / medium risk; JIT prep may strengthen its pack requirement but may not weaken review/security constraints.

## Forward-sync gate placement

`FS-GATE-01` is a Controller merge gate and not a Task node. It must not block harmless planning or branch-local implementation preparation.

Before the first production v0.5 implementation merge, the Controller must:

1. re-read live `version/v0.4.0` and `version/v0.5.0`;
2. reconcile all v0.4 changes since v0.5 root `0306ea16549ac1497969f3fcff88de885c6ffdc0` into the authoritative v0.5 line;
3. re-evaluate Frozen Product/L2/DAG currentness against the reconciled exact SHA;
4. if Product/L2 semantics are affected, stop for amendment/currentness review instead of silently merging implementation;
5. record the exact post-sync v0.5 SHA as merge/currentness authority.

At this freeze checkpoint, live v0.4 is `b95c830e29323ba694485b10533413d23b142483`, so `FS-GATE-01` has a real pending delta.

## Deferred / non-goal disposition

No P0 Task exists for Go/Cargo/Maven, Popular Index/predictive prefetch, workstation/package-manager management, generalized resolver authority, FastDev archival, Operations Intelligence/DomainHarness/AI Runtime/LLM remediation, v0.6 Service/Ingress, a second Worker/Environment lifecycle authority, a second Network authority, or a universal same-worker cache/store.

FastDev may only be referenced as bounded implementation/mechanism evidence already admitted by Frozen L2. Archival remains forbidden until Version Closure has an explicit capability-disposition matrix.

## Freeze transition

```text
TASK_DAG=DAG-v0.5-R0
TASK_DAG_STATE=FROZEN
TASK_COUNT=12
SAFE_PARALLEL_AFTER_T001=T-002,T-004,T-005,T-006,T-007,T-008,T-009
FORWARD_SYNC_STATE=DELTA_PENDING_GATE
TASK_PACK_STATE=NOT_STARTED
IMPLEMENTATION_AUTHORIZATION=NO
FASTDEV_ARCHIVAL=NOT_AUTHORIZED
```
