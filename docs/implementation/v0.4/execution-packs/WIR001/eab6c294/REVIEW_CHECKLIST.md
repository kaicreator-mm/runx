# WIR001 REVIEW CHECKLIST — PREPARATION DRAFT

Independent Strong-capable review on the exact candidate SHA (RISK=high; REVIEW_POLICY=required fresh independent exact-SHA concern review; L3_REQUIRED=YES). Reviewer owns the concern review; Controller accepts completion. The Builder never passes this checklist on the reviewer's behalf.

## 0. Binding and staleness (fail closed)
- [ ] Bound pack identity verified: pack_id, task_id, base_sha/base_tree filled by the Controller (not PENDING), branch = task/v0.4-WIR001-composition-convergence cut at the live integration SHA, manifest_sha recorded.
- [ ] `API002@<40-hex merge SHA>` replaced the PENDING_MERGE placeholder; every `[P]`/PENDING anchor in IMPLEMENTATION_MAP re-anchored from the merged API002 tree.
- [ ] Dependency completion identities match the bind-time DAG (all nine: RT003, ALLOC001, NET001, ENV003, CHK002, CHK003, RES001, RES002, API002) + transitives.
- [ ] Pinned standard revision 88aa35a6ac6ceec859c7c1d9114828873842c0c5; W2-R1 blob 2a55c8fc…; AMENDMENT-A1 blob 64e30b4e…; W1-R1 blob 75326dcf….
- [ ] Every IMPLEMENTATION_MAP anchor symbol-verified at the candidate SHA (line numbers are navigation only); any mismatch => STOP TASK_PACK_DEFECT (no fuzzy re-anchor).

## 1. The no-owner-edit invariant (the pack's core risk)
- [ ] Diff touches ONLY allowed_write_set paths; every owner module in read_only_imports is byte-identical (except the two import specifiers IF AND ONLY IF Q6 was adjudicated A).
- [ ] No business semantics changed in any owner module: construction argument values, registration order and wiring are the only deltas; no owner decision logic, error text, schema, wire shape, or negotiation logic altered.
- [ ] No S0 contracts edit; no new public CLI command; no UI; no new external dependency without a recorded owner-pack need; root manifests edited only for a verified registration gap (Q8).
- [ ] Semantic defects met along the way are documented as owner-routing notes (L3 + evidence), not fixed in wiring.

## 2. Composition correctness (K3)
- [ ] The composition graph uses only owner ports: RT003 revision service feeds the gateway `runtimeRegistry` (legacy lookup projection semantics preserved — agent-gateway.ts:490 shape); ENV003 registry gets ENV002; CHK002/RES001/RES002 get the ENV003 registry; allocator ports expose exactly the owners' port methods (`releaseEnvironment` / RES002 resume port).
- [ ] `createControlPlane` strictness respected; new deps are additive optional fields; direct-construction negatives (DC-MN-COMP-1/2) exist and pass.
- [ ] `cp.environmentAgents` is non-null in production when configured and null-with-explicit-reason when not (legacy loops unchanged).
- [ ] Node entry: `revisionLane` resolver wired (deferral at main.ts:216-219 resolved); `registerCheckpointSaveCaptureHandler` (runner:667) and `registerCheckpointRestoreInstallHandler` (runner:753) each registered exactly once with strict deps (capture codec + put authority; createCheckpointRestorer port only — no staged-proof minting).
- [ ] Resume `worker.agent_incarnation_id` resolution matches the adjudicated Q option (WIR001-composition lookup or API002 route) and fails closed typed when unresolvable.

## 3. Capability / config fail-closed matrix (K1, N1)
- [ ] All six matrix rows implemented and tested: build (N1-1), registry (N1-2), storage durability (N1-3), network gate (N1-4), principal channel (N1-5), gated-OCI agent (N2b/N1-6); each with a stable machine-readable reason string asserted exactly.
- [ ] Each disabled capability leaves the legacy Job path operational (companion positives F3/F4 run on the same build).
- [ ] Invalid config never half-enables a feature (DC-MN-CFG-1); zod schema additions are additive with sane defaults and fail-closed optional groups.
- [ ] No ungated/bridge/host/ProcessRuntime fallback introduced anywhere; A1 lane stays inert for legacy prebuilt Jobs (K6).

## 4. Migration registry (K2, F1, F2, F5)
- [ ] One ordered registry exists (new store/migrations.ts); entries owner-attributed; duplicate version / non-monotonic order rejected at startup (DC-MN-MIG-1).
- [ ] Registry-driven gate preserves IncompatibleStoreSchemaError semantics (newer DB refused, file unmodified — DC-MN-MIG-2); one-transaction apply; never lowers user_version; never drops unknown state; no down-migration.
- [ ] v0.3 DB fixture (adjudicated Q2 option) migrates additively with v0.3 rows preserved (F1); interrupt-mid-migration leaves the DB at the prior version (F5).
- [ ] Constructor ordering (foreign_keys → single-active lock → gate → idempotent SCHEMA_SQL) unchanged; reopen at head is a no-op.

## 5. Capability negotiation (K4, K5)
- [ ] No Environment command can reach an agent lacking capability: CP-side satisfaction (registry:271,286) + node-side re-check verified by N2 end-to-end on the assembled build.
- [ ] Revision-backed Job dispatch goes only to gated-OCI-capable agents; incapable pool ⇒ typed fail-closed (N2b), zero processes launched.
- [ ] Legacy agents receive only Job work; legacy gateway routes untouched.

## 6. Tests, evidence, process
- [ ] Every oracle P1..P3 / N1-1..N1-6 / N2 / N2b / F1..F4 (+ F5/F6, DC-MN-*) has a kernel-named test or recorded evidence item; coverage table maps K1..K6.
- [ ] `pnpm install --frozen-lockfile` clean; `pnpm typecheck`; `pnpm test` >= baseline counts; smoke (P2 mechanics post-API002) recorded with topology.
- [ ] Evidence under verify/v0.4-wir001/<run-id>/: raw .txt + SHA256SUMS over committed blob bytes; head/tree, base, host/toolchain identity, commands/exits, counts, sanitized results, explicit non-claims (real gated tuple only where actually run; WSL2/non-cross-machine non-claims recorded).
- [ ] No credentials/signed URLs/private Hidden data in evidence; no EOL-only rewrite of packages/network/test/__snapshots__/gateway-config.test.ts.snap committed.
- [ ] L3 at docs/implementation/v0.4/l3/WIR001_composition-convergence.md: interface inventory, kernel predicates mapped to code, oracles, owner attribution, capability/config inventory.
- [ ] DISPATCH-PROTOCOL §3b R2 routing honored (one local operator end-to-end; Web review); §3c coverage table + adversarial negatives present; §3d P0/P1 bar and round cap 2 respected.
