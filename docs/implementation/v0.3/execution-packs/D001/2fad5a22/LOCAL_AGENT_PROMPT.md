# Local Agent Prompt — D001

Execute Issue #34 on branch `task/v0.3-D001-eip-reconciliation`, exact base `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`.

Read first:

- `docs/implementation/v0.3/task-packs/D001_eip-reconciliation.md`
- `docs/implementation/v0.3/l3/D001_eip-reconciliation.md`
- `docs/implementation/v0.3/l3/D001_provider-eip-evidence-2026-09-29.md`
- every file in this Execution Pack.

Implement only the bounded D001 concern. The persistence authority and orchestration boundary are already selected in `IMPLEMENTATION_MAP.md`; do not choose an alternate architecture.

Critical rules:

1. persist break-glass intent before provider allocation;
2. use deterministic provider idempotency + ECF identity for Aliyun and Tencent;
3. make allocate-response ambiguity/restart rediscoverable without duplicate allocation;
4. persist observed provider resource identity;
5. destructive cleanup requires positive ownership proof;
6. replace `sshEips` process-local ownership as authority;
7. keep release/cleanup idempotent and retryable;
8. do not broaden into Lease redesign, D003, N001/N002, or generic provider tagging.

Run focused provider/control-plane/CLI tests and then:

```bash
pnpm typecheck
pnpm test
```

Open one focused PR to `version/v0.3.0`, report exact HEAD and test counts in #34/PR, then stop for REQUIRED Fresh Independent Review. Do not merge.
