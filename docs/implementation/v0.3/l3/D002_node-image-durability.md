# L3 Implementation Evidence — D002 NodeImage registry durability

Status: **PRE-FREEZE / COMPACT REFERENCE PACK READY**  
Task Pack: `docs/implementation/v0.3/task-packs/D002_node-image-durability.md`  
Product authority: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`  
Architecture: ADR-007 + ADR-010  
Prepared: 2026-09-29

## 1. Task intent

Make NodeImage revision registration and active-revision selection survive Control Plane restart without creating a second conflicting configuration authority.

Current source explicitly states the gap:

- `packages/control-plane/src/config.ts::NodeImageRegistry` keeps revisions and `activeId` in memory;
- runtime `register()` is in-memory only;
- `packages/cli/src/node-images.ts` registers/activates newly baked or manually registered image revisions through that runtime registry;
- configuration-provided `nodeImages` / `activeNodeImageRevision` currently seed the registry at process construction.

The selected v0.3 contract is:

> Mutable runtime NodeImage registry state is durable Control Plane state. Static config is a bootstrap seed for an empty durable registry, not a continuously competing source of truth. Once durable state exists, restart reconstructs the same revision set and active revision from that durable state.

## 2. Closest references

### 2.1 Project-local source of truth

Primary implementation/reference paths:

```text
packages/control-plane/src/config.ts
packages/control-plane/src/store/schema.ts
packages/control-plane/src/store/sqlite.ts
packages/control-plane/src/scheduler.ts
packages/cli/src/node-images.ts
packages/admin/test/admin.test.ts
```

Strong local facts:

- `NodeImageRegistry.register(revision, activate)` is already the narrow mutation seam;
- scheduler image selection already consumes one active registry abstraction;
- Admin/CLI image build/register flows already produce immutable `NodeImageRevision` objects;
- SQLite is the frozen v0.3 durable Control Plane store;
- current SQLite schema has no NodeImage table, so durability is genuinely absent rather than merely untested.

### 2.2 Structural reference — Taskcluster Worker Manager

Reference: `taskcluster/taskcluster@d7391c8fe1fcd90f9ff1f23bae3339a7403c0f89`, MPL-2.0.

Reuse only the lifecycle principle already adopted by #16/D001:

```text
persist intended/observed resource identity
-> reconstruct runtime view from durable state
-> scanner/consumer uses persisted truth rather than process memory
```

Do not copy Taskcluster schemas or provider abstractions.

## 3. Selected data/authority model

A minimal durable representation SHOULD preserve the equivalent of:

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

Exact schema naming is an implementation detail, but these invariants are not:

1. `revision_id` is immutable identity.
2. Registering the same `revision_id` with byte/semantic-equivalent content is idempotent.
3. Registering the same `revision_id` with different content fails closed; it must not overwrite history silently.
4. An active revision, when non-null, MUST reference a registered revision.
5. Activation and revision registration must not expose an active id that has no durable revision row.
6. Restart rebuilds registry ordering/content and active id from SQLite.
7. Config seed is used only when durable registry state is empty/uninitialized.
8. Once durable state exists, a stale config file must not silently roll back an operator's runtime activation.

## 4. Bootstrap / migration semantics

On first v0.3 startup against an existing database with no durable NodeImage registry rows:

```text
read config nodeImages + activeNodeImageRevision
-> validate all revisions
-> validate active id references one seeded revision when non-null
-> transactionally seed durable registry state
-> construct runtime registry from durable state
```

Subsequent startup:

```text
read durable registry
-> durable rows/state are authoritative
-> reconstruct runtime registry
```

If durable state is malformed, references an unknown active id, or contains conflicting revision identity/content, startup/activation fails closed. Do not silently fall back to "newest" when an explicit active identity is corrupt/unknown.

## 5. Tests to add / preserve

### Preserve

- current scheduler tests proving pinned NodeImage selection;
- Admin image registration/build flows;
- NodeImage schema validation and immutable revision behavior already covered elsewhere.

### Add

1. **Register + activate survives reopen**
   - file-backed SQLite store;
   - register revision A, activate A;
   - close/recreate Control Plane/registry;
   - list + active id remain A.
2. **Multiple revisions + active selection survives reopen**
   - A and B persist;
   - B active before restart;
   - B remains active even if static bootstrap config still names A.
3. **First-start config migration/seed**
   - empty durable registry seeds config revisions exactly once;
   - active config id becomes durable active id.
4. **Durable state beats later stale config**
   - after activation changes in DB, restart with old config does not revert it.
5. **Unknown active revision fails closed**
   - corrupted/malformed durable active ref cannot cause scheduler to pick an arbitrary revision.
6. **Revision identity conflict**
   - identical retry is idempotent;
   - same id/different payload is rejected.
7. **Activation atomicity**
   - activation cannot commit without registered target revision;
   - failure does not leave partial active state.
8. **Scheduler integration**
   - after reconstructed restart, next placement records the same active `node_image_revision` and provider image mapping.
9. **HTTP/Admin path**
   - register/activate through the existing mutation surface changes durable state, not only a local cache.

## 6. Core implementation constraints

Preferred bounded direction:

```text
SQLite Store owns durable NodeImage rows/state
        ↓
Control Plane creates a store-backed/reconstructed NodeImageRegistry
        ↓
Scheduler + Admin/CLI use the same registry authority
```

The exact class factoring may vary, but avoid two writable authorities such as:

```text
config file <-> runtime memory <-> SQLite
```

with implicit last-writer-wins behavior.

Config is bootstrap input, SQLite is runtime authority.

## 7. Failure matrix

| Failure | Required behavior |
|---|---|
| process restart after successful activation | same active revision reconstructed |
| crash after revision insert before activation | revision may exist inactive; active identity remains previous valid value |
| activation target missing | reject; no active-state mutation |
| same id, same payload retry | idempotent success |
| same id, different payload | fail closed / conflict |
| durable registry exists + stale config | durable state wins |
| durable active id corrupt/unknown | fail startup/registry initialization; no arbitrary fallback |
| Admin/HTTP cache stale | cache may refresh, but durable CP state remains authority |

## 8. Do / Don't

### Do

- use existing SQLite durability and transaction boundary;
- keep `NodeImageRevision` immutable;
- preserve scheduler's one-registry dependency;
- test restart with a real file-backed DB;
- make seed/migration deterministic and one-way into durable authority.

### Don't

- do not make `ecf.config.json` and SQLite co-equal mutable authorities;
- do not persist only `activeId` while losing the revision payload;
- do not auto-activate the newest image after an unknown/corrupt active identity;
- do not redesign image baking (I001) or provider image creation;
- do not add generalized artifact/workspace registries.

## 9. Acceptance mapping

| D002 acceptance | Evidence |
|---|---|
| active revision survives restart | file-backed reopen tests |
| deterministic reconstruction | multi-revision + stale-config tests |
| stale/unknown fails closed | unknown-active + conflict tests |
| migration/backward compatibility | empty-DB config-seed test |
| inspectable currentness | list/active API/registry assertion + scheduler placement evidence |

## 10. Model / execution routing

- This compact L3 freezes the authority model above.
- Builder may be a lower-cost/local coding model with `F1_BOUNDED_IMPLEMENTATION` once the JIT Execution Pack maps exact Store methods/schema/tests on the then-current SHA.
- Review remains `required` because persistent state and activation identity are affected.
- Any proposal to make config authoritative again, change public NodeImage identity, or build a generalized registry is `F3_ARCHITECTURE_REQUIRED`.