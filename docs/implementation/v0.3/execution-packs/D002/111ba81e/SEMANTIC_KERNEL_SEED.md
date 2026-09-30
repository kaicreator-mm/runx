# D002 Semantic Kernel Seed

This file freezes the implementation semantics that MUST NOT be delegated to a bounded Builder. It is additive to the Task Pack, L3 and JIT Execution Contract; if any conflict is discovered, STOP and escalate rather than inventing a third authority.

Exact execution base: `111ba81e9a62cdf1347888fe8ce8ccab901350d7`  
Issue: #35  
Branch: `task/v0.3-D002-node-image-durability`

## 1. Durable authority state

Use SQLite as the single mutable runtime authority with two logical records:

```text
node_image_revisions
  revision_id TEXT PRIMARY KEY
  payload_json TEXT NOT NULL
  created_at TEXT NOT NULL

node_image_registry_state
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1)
  active_revision_id TEXT NULL
  initialized_at TEXT NOT NULL
  updated_at TEXT NOT NULL
```

`node_image_registry_state` is an **initialization marker**, not only an active-id holder. This is required because an intentionally empty registry is still initialized durable authority.

Do not decide initialization from `COUNT(node_image_revisions) > 0` alone.

### Corruption rule

```text
state row absent + zero revision rows      => UNINITIALIZED (config may seed once)
state row absent + one or more revisions  => CORRUPT / FAIL CLOSED
state row present + active NULL            => initialized, no explicit active pin
state row present + active known revision  => initialized, valid
state row present + active unknown         => CORRUPT / FAIL CLOSED
```

Never recover an unknown active id by selecting newest.

## 2. Store port seed

Equivalent names/factoring are allowed, but the Store must expose semantics equivalent to:

```ts
interface NodeImageRegistrySnapshot {
  initialized: boolean;
  revisions: NodeImageRevision[];
  activeRevisionId: string | null;
}

interface Store {
  getNodeImageRegistrySnapshot(): NodeImageRegistrySnapshot;
  seedNodeImageRegistry(
    revisions: readonly NodeImageRevision[],
    activeRevisionId: string | null,
    at: Timestamp,
  ): NodeImageRegistrySnapshot;
  registerNodeImageRevision(
    revision: NodeImageRevision,
    activate: boolean,
    at: Timestamp,
  ): NodeImageRegistrySnapshot;
  activateNodeImageRevision(
    revisionId: string,
    at: Timestamp,
  ): NodeImageRegistrySnapshot;
}
```

If no standalone activate path is needed by current product code, `activateNodeImageRevision` may remain internal to the DAO or be omitted from the public Store interface, but its invariant still applies to register+activate.

## 3. Canonical revision identity

`revision_id` is immutable identity.

For an existing id:

```text
canonical(existing payload) == canonical(requested payload)
  => idempotent success; never append a duplicate runtime revision

canonical(existing payload) != canonical(requested payload)
  => EcfError("conflict", ...); no overwrite; no activation change
```

Canonical comparison must be semantic/deterministic, not dependent on caller object key insertion order. Parsing through `NodeImageRevisionSchema` and canonical object-key serialization is acceptable.

Do not compare only `created_at`, image id, or digest.

## 4. First-start seed transaction

Before exposing the runtime registry:

```text
BEGIN
  read state row + revision rows

  if state exists:
      COMMIT/return current durable snapshot
      # config MUST NOT rewrite durable state

  if state absent and revision rows exist:
      ROLLBACK -> fail corrupt/incomplete durable state

  validate config revision identities/content
  validate configured active id is NULL or references one config revision
  insert all config revisions idempotently within this transaction
  insert singleton initialized state row with configured active id
COMMIT
read/return durable snapshot
```

An empty config still inserts the singleton state row. Therefore changing config later cannot seed a previously initialized-empty database.

Any error rolls back the whole seed. No half-seeded revision set or dangling active identity may be visible.

## 5. Runtime register transaction

Current mutation seam is `NodeImageRegistry.register(revision, activate)` and must remain the single scheduler/Admin-visible authority.

Durable operation ordering:

```text
NodeImageRegistry.register(...)
  -> persistence.registerNodeImageRevision(...)
       BEGIN
         require initialized state
         compare/insert revision
         if activate:
            verify target row exists
            update singleton active id
       COMMIT
       return durable snapshot/result
  -> only after durable success mutate in-memory revision list / activeId
```

If persistence fails, the shared in-memory registry MUST remain unchanged.

If same id + same payload is retried, do not duplicate the in-memory list. If `activate=true`, activation is still idempotently applied.

## 6. Restart reconstruction

Control Plane construction must be equivalent to:

```ts
const store = new SqliteStore(config.dbPath);
let snapshot = store.getNodeImageRegistrySnapshot();
if (!snapshot.initialized) {
  snapshot = store.seedNodeImageRegistry(
    config.nodeImages,
    config.activeNodeImageRevision ?? null,
    clock(),
  );
}
const nodeImages = new NodeImageRegistry(
  snapshot.revisions,
  snapshot.activeRevisionId,
  {
    register: (revision, activate) =>
      store.registerNodeImageRevision(revision, activate, clock()),
  },
);
```

Exact constructor shape may vary. The invariants do not:

- Store snapshot is read before scheduler/Admin exposure.
- SQLite wins on every subsequent start once initialized.
- config remains available as configuration data but is not replayed over durable runtime state.
- Scheduler, API and embedded Admin all receive the one reconstructed registry instance.

## 7. Registry behavior

The current historical behavior when `activeId === null` may remain: select newest matching revision for provider/region. D002 does not invent a mandatory active pin.

But:

- an explicit non-null active id MUST exist;
- constructor/reconstruction with unknown explicit active id fails closed;
- `register()` may not append duplicate same-id entries;
- persistence callback is invoked before memory changes.

## 8. Required focused tests

At minimum implement these with a real file-backed temp SQLite DB where restart matters:

```text
D002-T01 first start seeds config once, including singleton marker
D002-T02 empty config still becomes initialized; later config does not seed it
D002-T03 register+activate survives close/reopen
D002-T04 stale config A cannot roll back durable activation B
D002-T05 same id + same payload is idempotent and list length remains stable
D002-T06 same id + different payload => conflict; active id unchanged
D002-T07 activate missing target => fail closed; active id unchanged
D002-T08 state missing + revision rows present => corruption/fail closed
D002-T09 state active id references missing revision => corruption/fail closed
D002-T10 API POST register persists and GET after CP reopen returns same state
D002-T11 scheduler after reopen resolves same active revision/provider image
```

`D002-T02` is mandatory; it prevents a subtle config-as-second-authority regression.

## 9. Forbidden shortcuts

- no `if revisions.length === 0 then seed config` without an initialization marker;
- no config rewrite on every process start;
- no memory mutation before SQLite commit;
- no `INSERT OR REPLACE` for revision identity;
- no duplicate array append on idempotent retry;
- no fallback-to-newest for unknown explicit active id;
- no image baking/provider lifecycle changes;
- no generalized registry framework.

## 10. Builder stop conditions

STOP and report to #35 rather than broadening scope if any of these are required:

- changing `NodeImageRevision` public identity/schema;
- changing scheduler placement semantics beyond reconstructing the same registry;
- moving mutable authority back to config;
- modifying provider image creation/baking;
- adding a second database or persistence authority;
- changing SQLite topology/locking behavior owned by D003.
