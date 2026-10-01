# INT001 — Execution Contract (exact base 0048712)

Binding per the Task Pack (docs/implementation/v0.3/task-packs/INT001_integration.md).
Deviations outside the write set or semantics require returning to the Controller.

## Goal
Converge the accepted upstream v0.3 concerns into ONE coherent production
candidate: one authoritative configuration path per concern, coherent
startup/migration ordering, no enforcement bypass paths, no duplicate
ownership of lease/image/network/execution state — dependency-complete for
VAL001.

## Known REQUIRED convergence items (from the live state)
1. **E3-2 host network provisioning** (from N002 E3, registry-recorded): the
   per-job netns gate needs host `net.ipv4.ip_forward=1` and a MASQUERADE
   rule for the 10.221/16 job prefix for beyond-local delivery; the bare
   worker host has neither and no pack owns provisioning. Converge this into
   the AUTHORITATIVE worker bootstrap path (I001 image injection scripts /
   node-agent startup), not an ad-hoc script: idempotent, fail-closed
   direction (a worker without provisioning must not accept gate-dependent
   jobs — route per existing patterns).
2. **Collision/authority matrix**: recompute against the live tree — verify
   no concern has two owners (lease/assignment E002, image/provenance I001,
   network gate N002, store D003, admin bootstrap S001, woodpecker env
   W001/#97, autoscaler W001). Record the matrix in the pack BUILD-RECORD.
3. **Startup/restart ordering**: CP (D003 single-active) ↔ admin (S001) ↔
   node-agent (assignment acquisition + gate) startup/restart journeys run
   green locally.

## Write set (per the Task Pack)
Central composition/config/migration wiring for frozen upstream outputs;
integration tests and startup/restart fixtures; integration docs for the one
authoritative configuration path; pack upkeep files. Nothing else: no
contract redesign, no absorbing unresolved concerns, no broad refactors.

## Gates
pnpm typecheck; pnpm test; focused startup/restart/failure Critical
Journeys (local); configuration/migration consistency checks; evidence
bundle (identity/commands/raw/SHA256SUMS) at the exact head.

## Review then merge
Fresh isolated subagent review (operator-authorized) -> Controller
currentness + expected-head CAS merge. INT001 owns integration-level LOCAL
validation only; VAL001 owns exact-SHA release validation.
