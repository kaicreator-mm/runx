# D002 Builder Handoff

Execute `kaicreator-mm/runx` Issue #35 on branch `task/v0.3-D002-node-image-durability`.

You are the bounded lower-cost Builder. Read, in order:

1. `docs/implementation/v0.3/task-packs/D002_node-image-durability.md`
2. `docs/implementation/v0.3/l3/D002_node-image-durability.md`
3. `docs/implementation/v0.3/execution-packs/D002/111ba81e/SEMANTIC_KERNEL_SEED.md`
4. every remaining file in `docs/implementation/v0.3/execution-packs/D002/111ba81e/`

Exact execution base is `111ba81e9a62cdf1347888fe8ce8ccab901350d7`. Do not silently rebase or redesign NodeImage identity.

Implement the durable NodeImage authority exactly as frozen. The semantic kernel is mandatory implementation authority for the bounded Builder:

- `node_image_registry_state` (or equivalent singleton) is an initialization marker, so an initialized-empty database cannot later be re-seeded from changed config;
- config seeds durable state exactly once; SQLite is the mutable runtime authority thereafter;
- same revision id + same semantic payload is idempotent; same id + different payload is a conflict;
- register/activate commits durable state before mutating the shared in-memory registry;
- unknown durable active id and partial/corrupt durable state fail closed;
- runtime register/activate survives file-backed reopen and stale config cannot roll it back.

Implement the D002-T01..T11 focused cases from `SEMANTIC_KERNEL_SEED.md`, especially D002-T02 (empty seed is still initialized) and the HTTP/reopen path.

Forbidden: worker image baking/provider changes, generalized registry architecture, config+SQLite dual mutable authority, arbitrary-newest fallback for an unknown explicit active id, silent same-id payload overwrite, a second persistence backend, or SQLite locking/topology work owned by D003.

Run all focused and repository gates in the Execution Pack. On completion:

- commit only D002-owned changes to this branch;
- report exact HEAD, migration/schema/API changes and all test results to Issue #35;
- open one focused PR to `version/v0.3.0`;
- Review Policy is REQUIRED: do not self-merge.

If the implementation appears to require a different authority model than the semantic kernel, STOP and report `BLOCKED_ARCHITECTURE`; do not improvise.