# ENV002 local execution guidance

This repository artifact is subordinate to the Task Pack, `MANIFEST.yaml` and `EXECUTION_CONTRACT.md`. It is not a user-visible trigger and grants no authority beyond the bound dispatch.

## Claim before changing anything

1. Read Issue #122's latest non-superseded Builder dispatch and verify it assigns your exact `operator_id`.
2. Verify branch head, integration base, task-pack identity, pinned ADS revision and all four dependency completion identities against `MANIFEST.yaml`.
3. Verify the manifest contains exact 40-hex bound `base_sha`/`base_tree` and dependency SHAs, validates against the pinned schema, and ENV002 is the current S1 holder after RT003+ALLOC001.
4. Re-read the bound `store/schema.ts`, `store/sqlite.ts`, merged `runtime-revisions.ts` and merged `allocation.ts`. Any material mismatch or missing expected seam stops as `PACK_STALE_MATERIAL`/`EXECUTION_PACK_INVALID`; do not patch the pack yourself.
5. Post the required claim event/label transition only if the dispatch protocol authorizes your role.

## Implementation order

1. **L3 first.** Create `docs/implementation/v0.4/l3/ENV002_environment-lifecycle.md` with exact merged interface inventory, S1 DDL/migration version, transaction boundaries, CAS tuple and all K/P/N/F mappings.
2. **Tests first.** Add oracle-named tests for all `ENV002-P*`, `N*` and `F*`. Use file-backed SQLite for F1-F4 where persistence/migration is material. Add race tests that force two claims against the same durable Store.
3. **Store contract.** Append only ENV002 tables/indexes and schema-version compatibility logic to the S1 files. Reuse RT003 ConsumerReference storage and ALLOC001 allocation storage. Atomic service invariants must be expressed as single Store transaction methods.
4. **Core service.** Implement Environment create, claim/CAS progression, READY commit, execution admission/outcome recording, bounded history, tombstone finalization and restart reconstruction in `environments.ts`/`environments/**`.
5. **Failure handling.** Ensure stale/tombstoned callbacks are zero-mutation, partial Create ownership remains durable, newer schema refuses, v0.3 data migrates additively, and restart never replays effects.
6. **Boundary check.** No gateway/runner/codec/API/UI/provider/Release-Resume orchestration or contract changes.

## Non-negotiable semantic reminders

- Use `admitEnvironmentOperation(...)` from ENV001; do not write a competing state matrix.
- At every commit: no more than one live owner and one active operation.
- Every phase/terminal callback is CAS-fenced by the complete current identity required by ENV002-K3.
- READY is a positive-proof state: all four ENV002-K5 facts are required in the same current transaction.
- Delete removes one Environment reference, not a RuntimeRevision; another consumer means retain.
- Durable non-terminal facts after restart require verification, never automatic replay/new writer authority.
- No Environment implementation is allowed to masquerade as an immortal Job.

## Web Builder / Local Validator handoff

Under `DISPATCH-PROTOCOL-v0.4.md §3b`, the Web Builder writes L3/tests/code and pushes final code commit **C**, but does not claim local gate results. The Controller then dispatches `other:local-validator-01` to run the exact manifest gates in a clean WSL Linux checkout of C. The validator may add only an evidence commit **E** under `verify/v0.4-env002/**`; any product/test failure is reported, not repaired by the validator.

After validation, a different fresh Strong-capable Web Reviewer performs the exact-SHA concern review. Neither Builder nor Validator merges. Controller alone accepts/merges and releases S1 for CHK002.

## Stop classes

- Frozen task/architecture contradiction: `TASK_PACK_DEFECT` or `ARCHITECTURE_CONTRADICTION`.
- Pack identity/S1/material map malformed or stale: `EXECUTION_PACK_INVALID` / `PACK_STALE_MATERIAL`.
- Local gate/environment cannot run: `BLOCKED` with exact command/environment fact.

Stop on the affected path and report to #110 with a copy on #122; never widen freedom or scope.
