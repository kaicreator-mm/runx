# ENV001 exact-base execution contract — Environment Contract

**Exact base:** `version/v0.4.0@615dadd01895a325be2246f99c9f037e4dd8ed33` (tree `e9529633e5705c554e225b5a5230881951e3009f`). **Task Pack:** W0-R1 §ENV001 at `f23fdc95e3ce3887a10a1bc67c03beb832f1013f` (blob `5d780015be4026684fd1315d759fc90caf21d82e`) plus its shared frozen inputs and common rules — normative. This Execution Pack maps that authority onto this base and narrows execution freedom only; any apparent difference from Task Pack/L2/PRD is routed as `EXECUTION_PACK_INVALID`.

Issue `#113`. Risk high. `AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION`. Dependency root: no completion identities required. Shared `index.ts` is slot 2, after RT001 (see MANIFEST `serialized_slot`).

## 1. What must exist at the end (from Task Pack §ENV001, mapped)

1. A new versioned pure contract module `packages/contracts/src/environment.ts` (optionally split under `packages/contracts/src/environment/`) with zod schemas, inferred types, validators and semantic predicates for:
   - Environment record (tenant, opaque `revision_id`, workspace contract/root, compute/network defaults, state, generation, state_version, current owner, current checkpoint reference, next checkpoint revision, active operation, tombstone) — L2 §4 Environment row;
   - RuntimeOwner / allocation attachment (allocation or fixed reservation or lease_id+epoch, node, agent incarnation, materialization, actual digest, workspace instance, enforcer/capability identities, ended_at) — L2 §4;
   - EnvironmentOperation (op id, immutable input hash, idempotency key, expected generation/state_version, kind/phase, pinned owner/checkpoint/effect identities, terminal result/error) and the same-key/same-input vs same-key/different-input predicate;
   - Execution record (immutable argv/env/workdir/side_effects, accepted/started/terminal/ambiguous status, gate identity, private output refs, result) with execution-terminal distinct from allocation-terminal;
   - typed allocation consumer port (Job-or-Environment discriminated union) that delegates to the existing scheduler/lease authority — a port/type, never a fake forever-Job row;
   - command/result envelopes binding env/generation/owner/incarnation/op/execution and lease epoch, plus the current-authority fencing predicate (all fields must match, not only epoch);
   - agent capability descriptor and negotiation predicate: reject legacy/incompatible agents for Environment work while leaving the legacy Job flow accepted;
   - the admission matrix (Create / Execute / Save / Release / Resume / Delete, loss/interruption, tombstone) as pure predicates over state + operation phase, per Task Pack §ENV001 Contract and L2 §8 transition table;
   - domain service and allocation ports (interfaces only).
2. Tests `packages/contracts/test/environment*.test.ts` covering every `TEST_MATRIX.yaml` id.
3. L3 `docs/implementation/v0.4/l3/ENV001_environment-contract.md`: origin/action/precondition/success/failure matrix, ownership and operation-key matrix, typed allocation and capability signatures, execution-terminal vs allocation-terminal distinction, P/N/F oracles and owner attribution (ENV001 contract; ALLOC001 allocation adaptation; ENV002 Store/lifecycle; ENV003 execution; NET001 gate runtime; CHK001/CHK002/CHK003 checkpoint; RES001/RES002 release/resume; INT001/VAL001).
4. Phase B: one additive `index.ts` export line after RT001's line.
5. Sanitized exact-HEAD evidence under `verify/v0.4-env001/`.

## 2. Base-specific binding rules (narrowing)

- **`revision_id` is opaque.** Use `IdSchema` (or an ENV001-local branded alias of it). Do not import anything from RT001's module even after RT001 merges; a later concern may bind the projection. This keeps ENV001 free of a stacked code dependency.
- **Legacy agent protocol is read-only.** `agent.ts` (`HeartbeatRequestSchema`, `JobAssignmentSchema`, `AgentStatusEventSchema`, `isStaleEpoch`, agent tokens) must not change. Environment envelopes and capability descriptors are new ENV001 schemas; wiring them into heartbeat/assignment transport belongs to later owners (ENV003/NET001/WIR001). Absence of an Environment capability on a legacy agent must evaluate to "Environment unsupported", never to "Job unsupported".
- **No second scheduler/lease authority.** Reference existing identities by import (`ComputeLease.lease_id/epoch`, `FixedPoolNode.node_id`); do not redefine lease/pool state machines, transitions or acquisition tokens.
- **No export-name collisions.** Existing exports include `ExecutionSpecSchema`, `SideEffectsSchema`, `JobStateSchema`, `AgentStateSchema`, `LeaseStateSchema`, `HeartbeatRequestSchema`, `isStaleEpoch`, `ErrorCodeSchema`, `EcfError`, and RT001 will add `RuntimeRevisionRecord*`/`Build*`/`RuntimeConsumerReference*`/`RUNTIME_REVISION_*` names. ENV001 identifiers use distinct names (e.g. `Environment*`, `EnvironmentOwner*`, `EnvironmentOperation*`, `EnvironmentExecution*`, `AllocationConsumer*`, `ENV001_*`). Verify at Phase B with workspace typecheck.
- **Versioning without a new registry.** Declare an ENV001 contract version literal inside the module; do not create a shared registry file.
- **Error/outcome classes are local.** Distinguish denied / conflict / unsupported / unavailable / ambiguous / terminal error with an ENV001-local enum; do not edit `ErrorCodeSchema`.
- **CHK001 boundary.** Environment carries a checkpoint *reference* and next revision counter only. Checkpoint descriptor, manifest, publication CAS and restore schemas are CHK001's and must not be defined here.
- **Pure only.** No timers, I/O, SQLite, provider, network gate, runner or orchestration code; no package/manifest/lockfile change.

## 3. Gates (all on the final Phase B exact HEAD, raw output retained)

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/contracts typecheck
pnpm exec vitest run --project @ecf/contracts
pnpm typecheck
pnpm test
```

Phase A may run the same gates for Builder feedback; only Phase B final-HEAD results are completion evidence. Baseline at this base: contracts 1 file / 23 tests; full 81 files / 1018 tests; all exits 0 (Controller preparation baseline, not evidence). At Phase B the baseline is whatever the rebound base (post-RT001) measures; record both.

Evidence rules are identical to RT001: `.txt` raw output (root `.gitignore` ignores `*.log`), `SHA256SUMS` over committed blob bytes, record eol method (`core.autocrlf=true` on reference host); never edit root `.gitattributes`/`.gitignore`.

Known host side effect (observed at this base during Controller preparation): on a `core.autocrlf=true` Windows checkout, `pnpm test` rewrites `packages/network/test/__snapshots__/gateway-config.test.ts.snap` with LF line endings (EOL-only working-tree change, zero content diff). It is outside this write set: restore it (`git checkout -- <path>`) before committing; never commit it and never treat it as a snapshot update.

## 4. Stop conditions

Stop and route to Controller (`#110`, copy on `#113`):

- Task Pack/L2 contradiction or unknown semantic choice (e.g. a transition not determinable from Task Pack §ENV001 + L2 §8) — `TASK_PACK_DEFECT` / `ARCHITECTURE_CONTRADICTION`;
- any need to edit outside the write set (legacy `agent.ts`, `lease.ts`, `pool.ts`, `common.ts`, other packages, manifests);
- reaching Phase B before the Controller's rebind record exists on `#113`, or live base drift into `material_paths` other than the RT001 slot delta the Controller classified;
- inability to run gates (`BLOCKED` with command/exit/raw output).

Builder output: one focused PR from `task/v0.4-ENV001-environment-contract` to `version/v0.4.0` after Phase B (a draft PR during Phase A is allowed but is not a review subject), execution report on `#113`, then request the required fresh independent exact-SHA review. No self-review, merge, `base_sha` rewrite or claim of ALLOC001/ENV002/ENV003/NET001/INT001/VAL001 behavior.
