# Local Agent Prompt — D003

Execute Issue #36 on branch `task/v0.3-D003-sqlite-single-active`, exact base `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`.

Read first:

- `docs/implementation/v0.3/task-packs/D003_sqlite-single-active.md`
- `docs/implementation/v0.3/l3/D003_sqlite-single-active.md`
- every file in this Execution Pack.

Implement only the bounded D003 concern. The v0.3 semantic choice is already fixed: SQLite itself is the single-active authority via `locking_mode=EXCLUSIVE` plus actual lock acquisition before readiness. Do not introduce another architecture.

Critical rules:

1. file-backed DB must acquire lifetime exclusive admission before readiness;
2. second active process fails closed with actionable classification;
3. `:memory:` stays unaffected;
4. clean close and abrupt process death both allow successor recovery;
5. authoritative contention tests use separate OS processes;
6. offline backup/restore only; no hot/HA claim;
7. do not delete SQLite journal/WAL/SHM files;
8. preserve D002 NodeImage durable behavior;
9. no Postgres, PID lockfile, distributed lock, NFS support claim, or WAL-as-HA.

Run focused tests and then:

```bash
pnpm --filter @ecf/control-plane typecheck
pnpm exec vitest run --project "@ecf/control-plane"
pnpm --filter @ecf/cli test
pnpm typecheck
pnpm test
```

Open one focused PR to `version/v0.3.0`, report exact HEAD and test counts in #36/PR, then stop for REQUIRED Fresh Independent Review. Do not merge.
