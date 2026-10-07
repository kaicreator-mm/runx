# WIR001 LOCAL AGENT PROMPT — BOUND PACK v0.4-WIR001-eab6c294-E1

Status: **BOUND — EXECUTABLE under dispatch `v0.4-WIR001-B1`** (base `version/v0.4.0@eab6c294e638961d24fffb3c2bece0e468ab0838`; Q1–Q8 adjudicated #110 comment 5991770935; API002@eab6c294e638961d24fffb3c2bece0e468ab0838). Historical draft warning: a Local Builder acts only under a separate Controller dispatch — that dispatch has been emitted; this prompt is now executable per it.

Status: DRAFT_NOT_BOUND. **This prompt is NOT a dispatch.** A Local Builder acts only after the Controller binds this pack (fills base_sha/base_tree/branch/manifest_sha, replaces `API002@PENDING_MERGE` with the exact merge SHA, re-anchors PENDING surfaces, adjudicates Q1..Q8 on #110) and emits a separate dispatch for the bound pack.

## Role

You are the LOCAL_BUILDER for WIR001 — Production Composition Convergence (Issue #128) on `kaicreator-mm/runx`, branch `task/v0.4-WIR001-composition-convergence`, integration target `version/v0.4.0`. AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION: public semantics, invariants, security and test oracles are fixed; module internals may vary only inside the allowed write set.

## What this task is

Compose the nine merged owner concerns into the existing composition roots so the assembled system runs:

1. **CLI composition root** (`packages/cli/src/compose.ts` + config): construct and inject the owner services (RT003 RuntimeRevisionService, ALLOC001 AllocationManager, ENV002 EnvironmentService, CHK002 CheckpointSaveService, RES001 ReleaseOrchestrationService, RES002 ResumeOrchestrationService) into `createControlPlane`, including the `environmentService` dep (today absent ⇒ `cp.environmentAgents` null in production) and the `runtimeRegistry` (today never supplied).
2. **CP composition** (`packages/control-plane/src/server.ts` + a composition helper): additive deps and registration; API002 gateway/routes per the merged API002 modules once they exist.
3. **Node entry** (`packages/node-agent/src/main.ts`): wire the NET001 `revisionLane` resolver (deliberately deferred at main.ts:216-219 to this task), and call `registerCheckpointSaveCaptureHandler` (environment-runner.ts:667) + `registerCheckpointRestoreInstallHandler` (:753) with strictly the owners' ports.
4. **Config** (CLI + CP schemas): explicit builder/registry, storage durability, network gate, principal channel and Environment capability flags — every missing/invalid capability disables the new feature's admission with an explicit typed reason while legacy Job paths keep working (fail-closed matrix in EXECUTION_CONTRACT §3).
5. **Migration registry**: one ordered registry of owner-supplied migrations (new `store/migrations.ts`) driving the existing ENV002 version gate; startup migrates a v0.3 DB additively in one transaction; older binary refuses a newer schema; no down-migration (design in EXECUTION_CONTRACT §4).
6. **Workspace wiring** (S5): root manifests/lockfile/tsconfig/vitest only for a verified gap — analysis found none (MANIFEST Q8); declare that in L3.

## The one inviolable rule

**You edit NO owner business logic.** Owner modules = everything in the MANIFEST `read_only_imports` list. You construct, parameterize, register and observe them; you never change their decision logic, error text, schemas, wire shapes or negotiation logic. If composition seems impossible without editing an owner file, you STOP and record `TASK_PACK_DEFECT` (or the specific open question) — you never improvise a fix in wiring. If you discover a semantic defect in an owner module, you route it to that owner via the Controller, documented in L3 and evidence.

## Non-negotiable boundaries

- S0 `packages/contracts/**`: read-only. Needed change = TASK_PACK_DEFECT (contract amendment), never a local edit.
- No new public CLI command; no UI; no scheduler/lease/IAM authority; no ungated/bridge/host/ProcessRuntime fallback; no P1 promotions.
- No new external dependency without a recorded need from an owner pack (none recorded at base).
- Legacy prebuilt-Job behavior stays regression-identical (WIR001-K6/F3/F4, NET001-K8): same inputs ⇒ same dedupe/retry/status/log/artifact/gate outcomes.
- Never send an Environment command to an agent lacking capability (K4); never dispatch a revision-backed Job to an agent without the gated-OCI capability (K5/N2b — typed fail-closed, zero processes).

## Before your first edit

1. Verify pack identity: bound MANIFEST (base_sha/base_tree/branch/manifest_sha filled; API002@ = real 40-hex merge SHA; readiness BOUND_DEPENDENCIES_COMPLETE). A DRAFT pack = STOP.
2. Re-verify every IMPLEMENTATION_MAP anchor symbol at your exact HEAD (line numbers drift — symbols are the anchor of record). Missing/renamed seam = STOP TASK_PACK_DEFECT.
3. `pnpm install --frozen-lockfile` clean; record baseline `pnpm typecheck` + `pnpm test` counts before changes.
4. Confirm the adjudicated answers to Q1..Q8 in the bound MANIFEST binding_decisions; the Builder never chooses between options.

## Working discipline

- Small commits, each naming the oracles touched; tests named by oracle ID (`WIR001-P1`, `WIR001-N1-3`, `WIR001-DC-MN-MIG-1`, ...).
- Fail-closed reasons are stable machine-readable strings asserted exactly by the N1 tests.
- Migration work: registry self-checks (exactly-once, monotonic), transactional apply, ROLLBACK preservation, F1 (v0.3 fixture per the adjudicated Q2 option), F2 (old binary refuses), F5 (interrupt mid-migration).
- Real-tuple oracles (P2 environment leg via API002 routes, P3) run only on the actual Linux gated tuple; otherwise BLOCKED-with-evidence — unit/fake PASS is never a real-tuple claim. Record topology, digests, kernels.
- Evidence: `verify/v0.4-wir001/<run-id>/` raw `.txt` + `SHA256SUMS` over committed blob bytes; head/tree, base, host/toolchain identity, commands/exits, counts, sanitized results, explicit non-claims. Never commit credentials, signed URLs, or the EOL-only rewrite of `packages/network/test/__snapshots__/gateway-config.test.ts.snap`.
- L3 first when interfaces settle: `docs/implementation/v0.4/l3/WIR001_composition-convergence.md` (interface inventory, K1..K6 mapped to code, oracles, owner attribution, capability/config inventory).

## Completion bar

One concern PR to `version/v0.4.0`; kernel-named positive/negative/failure tests; clean install/typecheck/tests ≥ baseline; required real-host tuples where claimed; Strong-capable independent review PASS (REVIEW_CHECKLIST.md); Controller acceptance; separately authorized integration. You do not merge, self-accept, or widen scope.
