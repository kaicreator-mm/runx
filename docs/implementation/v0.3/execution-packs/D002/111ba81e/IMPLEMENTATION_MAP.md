# D002 Implementation Map

Exact base: `111ba81e9a62cdf1347888fe8ce8ccab901350d7`  
Issue: #35

## Current gap

`packages/control-plane/src/config.ts::NodeImageRegistry` is process-local. Its comment explicitly says runtime registration is in-memory only. `packages/control-plane/src/store/schema.ts` and `sqlite.ts::Store` contain no NodeImage durability seam.

## Primary implementation map

| Path | Current role | Expected D002 change |
|---|---|---|
| `packages/control-plane/src/store/schema.ts` | SQLite DDL/table inventory | add minimal durable revision + singleton registry-state representation and indexes only if needed |
| `packages/control-plane/src/store/sqlite.ts` | Store port + SqliteStore DAO | add typed register/list/active-state durability methods with transaction/identity-conflict semantics |
| `packages/control-plane/src/config.ts` | config schema + in-memory NodeImageRegistry | refactor/reconstruct registry so mutable authority comes from durable state; preserve one registry consumed by scheduler |
| Control Plane composition/construction path | creates Store + registry | seed validated config only when durable registry empty, otherwise reconstruct from DB |
| `packages/cli/src/node-images.ts` | existing image register/activate mutation entry | ensure mutation reaches same durable authority if current wiring is process-local |
| relevant Admin route/tests | image mutation visibility | ensure Admin-facing register/activate/list reflects durable registry, not a second cache |
| `packages/control-plane/src/scheduler.ts` + tests | consumes active registry | preserve existing selection API; add restart reconstruction assertion rather than redesign scheduler |

## Schema direction

Equivalent minimal representation is expected:

```text
node_image_revisions
  revision_id PRIMARY KEY
  payload_json NOT NULL
  created_at NOT NULL

node_image_registry_state
  singleton key
  active_revision_id NULLABLE
  updated_at
```

Names may vary. Invariants may not.

## Transaction boundaries

- first-start seed of revision set + active id: transactional;
- register revision: identity-conflict guarded;
- register+activate may be one transaction where exposed atomically;
- activate target: verify durable row exists before updating active state;
- restart construction: read durable snapshot before exposing registry to scheduler/admin.

## Tests

Prefer focused additions under `packages/control-plane/test/**` with real file-backed temp DB reopen. Extend CLI/Admin tests only where their mutation path must prove durable wiring.

## Minimal implementation sequence

1. Run focused base typecheck/tests and record baseline.
2. Add DDL + typed Store methods and tests for same-id idempotency/conflict + active target validity.
3. Add one-time seed/reconstruction seam in CP construction; test stale config does not roll back DB state.
4. Route existing NodeImageRegistry mutation through durable authority while preserving scheduler-facing abstraction.
5. Add reopen + scheduler integration + Admin/CLI durability tests.
6. Run focused + full regression.
7. Open one focused PR. Do not include image baking/provider changes.
