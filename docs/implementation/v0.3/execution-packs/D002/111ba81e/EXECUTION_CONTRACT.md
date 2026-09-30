# D002 JIT Execution Contract

Issue: #35  
Task: `D002`  
Base: `version/v0.3.0@111ba81e9a62cdf1347888fe8ce8ccab901350d7`  
Branch: `task/v0.3-D002-node-image-durability`  
Merge target: `version/v0.3.0`  
Agent freedom: `F1_BOUNDED_IMPLEMENTATION`  
Preferred executor: lower-cost/local Builder after this contract/tests/reference pack

## Authorities

- Frozen DAG: `docs/TASK-DAG-v0.3.md`
- Task Pack: `docs/implementation/v0.3/task-packs/D002_node-image-durability.md`
- L3: `docs/implementation/v0.3/l3/D002_node-image-durability.md`

## Exact-base facts

- `packages/control-plane/src/config.ts::NodeImageRegistry` stores `revisions` and `activeId` in memory and explicitly documents runtime registration as in-memory only.
- `packages/control-plane/src/store/schema.ts` has no durable NodeImage registry/state table.
- `packages/control-plane/src/store/sqlite.ts::Store` has no NodeImage durability methods.
- SQLite is the selected v0.3 mutable Control Plane authority; config is bootstrap seed only once durable image state exists.

## Goal

Persist immutable NodeImage revisions and active-revision selection so restart reconstructs identical authority. Seed an empty durable registry from config exactly once; never let stale config silently roll back durable activation.

## Allowed write set

Primary:

- `packages/control-plane/src/config.ts`
- `packages/control-plane/src/store/schema.ts`
- `packages/control-plane/src/store/sqlite.ts`
- NodeImage-specific Control Plane construction/wiring required to reconstruct the registry from the Store
- `packages/cli/src/node-images.ts` only where existing register/activate mutation must target durable authority
- directly corresponding Control Plane/CLI/Admin tests

Anything that changes worker image baking, provider lifecycle, generalized registry architecture, or public NodeImage identity requires escalation.

## Frozen authority model

```text
first start + durable registry empty
  -> validate config nodeImages + active id
  -> transactionally seed durable state
  -> reconstruct NodeImageRegistry from durable state

subsequent start
  -> durable NodeImage state is authoritative
  -> stale config cannot roll it back
```

Required invariants:

1. same revision id + semantically identical payload is idempotent;
2. same revision id + different payload is conflict/fail-closed;
3. active id can reference only a registered durable revision;
4. activation cannot leave a dangling durable active id;
5. unknown/corrupt durable active id fails closed, never falls back to newest;
6. successful runtime register/activate survives file-backed SQLite reopen;
7. scheduler/Admin/CLI consume one reconstructed registry authority.

## Forbidden

- config and SQLite as co-equal mutable authorities;
- persist only active id while losing revision payload/history;
- automatic newest-image fallback on corrupt/unknown explicit active identity;
- redesign of I001 image baking or provider image creation;
- generalized artifact/workspace registry;
- silent overwrite of revision identity conflicts.

## Required commands

```bash
pnpm --filter @ecf/control-plane typecheck
pnpm --filter @ecf/control-plane test
pnpm typecheck
pnpm test
```

Use file-backed temp SQLite for restart/reopen tests; `:memory:` cannot prove durability.

## Completion

One focused PR with exact HEAD, migration/schema changes, Store API changes, seed/reopen/atomicity/conflict test evidence and proof that stale config does not replace durable runtime authority.