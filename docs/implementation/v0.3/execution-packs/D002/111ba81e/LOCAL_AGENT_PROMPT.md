# D002 Builder Handoff

Execute `kaicreator-mm/runx` Issue #35 on branch `task/v0.3-D002-node-image-durability`.

You are the bounded lower-cost Builder. Read, in order:

1. `docs/implementation/v0.3/task-packs/D002_node-image-durability.md`
2. `docs/implementation/v0.3/l3/D002_node-image-durability.md`
3. every file in `docs/implementation/v0.3/execution-packs/D002/111ba81e/`

Exact execution base is `111ba81e9a62cdf1347888fe8ce8ccab901350d7`. Do not silently rebase or redesign NodeImage identity.

Implement the durable NodeImage authority exactly as frozen: config may seed an empty durable registry once; SQLite is the mutable runtime authority thereafter. Use file-backed reopen tests, identity conflict protection and atomic active-revision semantics.

Forbidden: worker image baking/provider changes, generalized registry architecture, config+SQLite dual mutable authority, arbitrary-newest fallback, or silent same-id payload overwrite.

Run all focused and repository gates in the Execution Pack. On completion:

- commit only D002-owned changes to this branch;
- report exact HEAD, migration/schema/API changes and all test results to Issue #35;
- open one focused PR to `version/v0.3.0`;
- Review Policy is REQUIRED: do not self-merge.