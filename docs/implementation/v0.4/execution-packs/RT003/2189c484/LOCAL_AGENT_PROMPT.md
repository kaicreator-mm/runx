# RT003 local agent prompt — bind-only handoff

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@2189c48459ec954fcc11a1aea701fa0d8b20445d`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

This file is part of the BOUND Execution Pack for Issue #120 (base `version/v0.4.0@2189c48459ec954fcc11a1aea701fa0d8b20445d`, RT002 merged). Builder authorization comes only from the Controller builder dispatch on #120.

After Controller binding, execute only the bound pack on branch `task/v0.4-RT003-revision-binding`.

## Builder discipline after binding

1. Re-read Issue #120 live dispatch/current routing and the bound MANIFEST. Verify exact `version/v0.4.0` base SHA/tree, `RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4`, the actual `RT002@<merge SHA>`, Task Pack blob, pinned ADS revision, S1 holder and all material paths before touching code. Material drift or any remaining placeholder => stop for Controller rebind.
2. Write `docs/implementation/v0.4/l3/RT003_revision-binding.md` first. Map RT003-K1..K6 and every P1..P5/N1..N6/F1..F4 oracle to exact service/Store seams and owner boundaries.
3. Tests first. Preserve the Task Pack oracle IDs in test names. In particular prove atomic request-key claim/currentness, the one-transaction READY commit, crash-before-commit behavior, tenant not-visible semantics, READY immutability, retention uncertainty, v0.3 DB migration and the legacy prebuilt Job callback regression.
4. Product writes are limited to the bound MANIFEST write set. The expected implementation is a control-plane runtime-revision service plus RT003 additions to `store/schema.ts` and `store/sqlite.ts` while RT003 owns S1. Keep external RT002/registry I/O outside SQLite transactions.
5. Treat `packages/contracts/**`, `packages/control-plane/src/server.ts`, `packages/control-plane/src/agent-gateway.ts`, `packages/control-plane/src/index.ts`, API routes, root manifests/lockfile and CLI/config composition as read-only. Old prebuilt Jobs must continue through the existing injected `runtimeRegistry` callback; WIR001 owns production composition.
6. Do not delete registry objects, auto-promote NodeImage/config seeds, accept mutable tags/config IDs as manifest identity, or claim Environment/INT001/VAL001/Release behavior.

## Local validator handoff

Validate the exact code SHA C in a clean checkout with:

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/control-plane typecheck
pnpm exec vitest run --project @ecf/control-plane
pnpm typecheck
pnpm test
```

Also run RT003-F4 against a representative copied v0.3 file-backed DB and preserve raw `.txt` output, command exits/counts, host/toolchain identity, exact SHA/tree and `SHA256SUMS` under `verify/v0.4-rt003/<run-id>/`. If an evidence-only commit E is used, E may change only `verify/v0.4-rt003/**` and must name tested code SHA C.

## RT003-P5 separate real-tuple validation

RT003-P5 is a **separate zcode/local real-tuple validator dispatch** on the exact candidate SHA. It must use an RT002-built revision and independently cold-retrieve the recorded `repository@manifest_digest` from a host/runtime with no builder image store. Record exact registry, build/revision/digest/platform and host/runtime identities plus retrieval output. A fake registry, unit test, RT002-P4 evidence, or a warm builder-local image never satisfies RT003-P5. If the real tuple cannot run, report BLOCKED with exact command/exit/output; do not convert it to PASS.

## Stop and route

Stop and report to the Controller (#110, copy #120) for S1 drift/conflict, changed RT002 merged surface, any need to edit S0/contracts or the legacy server/gateway seam, any new dependency/root composition need, inability to express K1/K3 atomically in the existing Store scope, or any Task Pack/L2 contradiction. Never redesign or weaken an oracle locally.
