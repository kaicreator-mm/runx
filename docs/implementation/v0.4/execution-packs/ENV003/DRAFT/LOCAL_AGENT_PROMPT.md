# ENV003 local-agent prompt — DRAFT

> Do not execute this prompt while any `<BIND_AT_ENV002_MERGE>` token remains. This file is advisory output of analysis dispatch `v0.4-ENV003-P1`, not a Builder dispatch.

After the Controller binds the pack, work only on the exact dispatch branch/head and exact allowed write set in `MANIFEST.yaml`.

## Required order

1. Re-read Issue #123 latest non-superseded Builder dispatch, bound `MANIFEST.yaml`, W1-R1 §ENV003, and pinned ADS/dispatch protocol. Verify branch head, base SHA/tree, ENV002 + NET001 completion identities and zero bind placeholders. Material drift => stop.
2. Write/update focused L3 `docs/implementation/v0.4/l3/ENV003_runtime-ownership-fencing.md` first. Map K1–K6 and P/N/F oracles to exported schemas/constructors/transactions and exact tests.
3. Tests before implementation. Include every `ENV003-DC-*` direct-construction case from `FAILURE_MATRIX.yaml` plus legacy Job regression.
4. Web Builder creates only Web-owned new files. Local Builder applies only the line-local insertion map in `IMPLEMENTATION_MAP.md`, with zero deleted lines in shared files unless a bound Controller dispatch explicitly replaces that rule.
5. Never convert Environment execution into a Job, never call allocator release at command terminal, never implement Save/Restore/Release/Resume, and never add process reattachment/automatic replay.
6. Keep all external/process/container I/O outside ENV002 authority transactions. Validate full result envelope against current ENV002 authority before authoritative mutation.
7. On node execution: validate envelope/incarnation and workdir/seed before filesystem mutation; acquire owner-local exclusion; use NET001 gated OCI only; on every exit path teardown/reap; record fenced terminal; report idle only after true quiescence.
8. Run the bound unit/type/full gates on exact code SHA C. If local validation is a separate dispatch, Web Builder reports `validation-needed` and does not claim PASS. Validator evidence commit E may change only `verify/v0.4-env003/**`.
9. Real ENV003-P5 is separate exact-SHA local/platform validation on WSL/Linux root + Docker + nft. Missing tuple => BLOCKED, not fake PASS.
10. Before `IMPLEMENTATION_READY`, produce the §3c coverage table: every REVIEW_CHECKLIST row and K/oracle ID -> code location -> positive/adversarial test.

## Local shared-file discipline

Use exact anchors from `IMPLEMENTATION_MAP.md`. Before each edit, confirm the anchor occurs exactly once on the bound head. Apply additive insertion only. After each shared-file edit run `git diff --numstat` and verify builder-attributable deletions are zero. A changed/missing/multiple anchor is `PACK_STALE_MATERIAL`; do not guess.

Shared files currently anticipated: `packages/contracts/src/index.ts`, `packages/control-plane/src/agent-gateway.ts`, `packages/control-plane/src/server.ts`, optional `packages/control-plane/src/index.ts`, `packages/node-agent/src/main.ts`, optional `packages/node-agent/src/index.ts`, and `packages/node-agent/src/runner.ts` only if the Controller explicitly binds the optional registration seam. Never whole-file-rewrite these via Web transport.

## Required self-checks

- K1: mutate each envelope fence field independently; every stale form rejects before mutation.
- K2: legacy/incompatible capability transport spy sees zero Environment sends.
- K3: parent exit alone, surviving child/container, failed gate teardown, or unrecorded terminal each prevents idle.
- K4: allocation snapshot unchanged and release spy count zero after success/failure/timeout/cancel.
- K5: restart/prior incarnation cannot complete or relaunch old work.
- K6: absolute/traversal/symlink/special seed is rejected and no hook/ENTRYPOINT runs.
- N2: identical redelivery launches once; conflicting redelivery fails closed.
- F4: legacy Job dispatch/status/terminal regression remains unchanged.

Stop on any need to change generic Job terminal/allocator semantics, on unresolved ENV002/API transport identity, on bind placeholder, or on scope expansion into later tasks.
