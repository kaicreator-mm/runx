# D003 Exact-base Implementation Map

Base: `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`

## Exact-base source facts

`packages/control-plane/src/store/sqlite.ts` currently constructs `DatabaseSync(path)`, enables `PRAGMA foreign_keys = ON`, and executes `SCHEMA_SQL`; it has no process-lifetime single-active admission. D002 already added construction-time fail-closed handle cleanup and durable NodeImage tables, which must remain intact.

`packages/cli/src/compose.ts` ensures the DB parent directory exists and then `createControlPlane()` constructs the one `SqliteStore`; `System.dispose()` calls `cp.close()`. No second lock authority is needed in CLI.

## Primary implementation

Change `SqliteStore` construction only as needed:

```text
new DatabaseSync(path)
try:
  PRAGMA foreign_keys = ON
  if path != :memory::
    PRAGMA main.locking_mode = EXCLUSIVE
    use bounded/no-wait admission behavior
    BEGIN EXCLUSIVE
    COMMIT
  exec SCHEMA_SQL
catch:
  close db
  if exact sqlite busy/locked admission error -> focused single-active error
  else rethrow original class
```

The exact busy-timeout value may be minimal/zero so tests and startup do not hang; it must be documented and deterministic. Do not swallow `SQLITE_BUSY` and continue.

Keep the same `DatabaseSync` handle for the store lifetime so the SQLite EXCLUSIVE mode remains authoritative until `close()`.

## Error mapping

Use existing error vocabulary where practical, but preserve distinction:

```text
active owner / database busy
!=
permission/path/schema/corruption
```

The active-owner message may include the resolved/safe DB path but must not leak secrets or raw stack as the only guidance.

## Test harness

Add a small child-process fixture under `packages/control-plane/test/fixtures/**` or equivalent. It should:

- open `SqliteStore(file)`;
- write a representative committed record;
- signal `READY` to parent only after constructor/admission succeeds;
- stay alive until told to close, or be killable for abrupt-death test.

Parent tests must launch **separate OS processes**, not merely two `SqliteStore` objects, for the authoritative single-active proof.

Add focused tests for:

- second process conflict;
- orderly close then successor open;
- abrupt kill then successor open;
- offline DB copy/restore after close;
- `:memory:` regression;
- D002 NodeImage file-backed reopen regression.

## Documentation

Update `docs/OPERATIONS.md` and/or `docs/INFRA.md` with:

- local-disk single-active requirement;
- no NFS/shared-network filesystem support claim;
- no HA/multi-active claim;
- offline backup/restore procedure;
- operator response to active-owner lock conflict.

## Explicit non-changes

Do not add PID lockfiles, Postgres, distributed locks, WAL-as-HA, generic Store redesign, or D001/E001/N001 behavior.
