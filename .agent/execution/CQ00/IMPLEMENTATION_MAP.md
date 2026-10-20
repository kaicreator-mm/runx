# CQ00 exact-base implementation map (candidate)

**Read-only reconnaissance only.** Symbol references and file paths below derive from approved AUDIT/VALIDATION at `08d23d732db490fb3e9dd5682059803237be20ca` (AUDIT's historical line coordinates refer to earlier `ab0ba869` and MUST be re-resolved at implementation time). This activation PR does not modify any of them.

| Anchor | Baseline subject / work | CQ00 reader/harness responsibility |
|---|---|---|
| `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` | pnpm monorepo, Node >=24, pnpm@10.15.1, `typecheck` + Vitest scripts | Pin package/runtime identity, source-only script deps; do not update lock |
| `packages/*/src/**/*.ts` | 254 TS files and 82,635 textual lines in original audit; definition of branchSites | Portable TS AST size and direct import graph, explicit metric definition and report |
| `packages/control-plane/src/store/sqlite.ts` | `SqliteStore`, `listRevisions`, `runtime_revisions`, transaction methods | Real product data fixture / query/decode/decision instrumentation; never change transaction owner |
| `packages/control-plane/src/v06-oci-assignment-owner.ts` | OCI owner resolver `listRevisions().filter` hot path | Correctness oracle for R=100/1k/10k, A=1/100, 0/1/2/3 candidates and tenant/platform ambiguity |
| `packages/control-plane/src/agent-gateway.ts` | `reapUndeliveredOci` | Integrated invocation rate and correct fail-closed decisions |
| `packages/admin/src/server.ts` | `createAdminServer`, storage/report scan, listener probe and `/api/v1/me` | Local synthetic work workloads and same-process responsiveness; use auth fixture |
| `packages/admin/src/cp-client.ts` and `packages/admin/src/application-api.ts` | existing separate CP transports | Real socket slow-headers/body workload, count mutation dispatch and unknown outcome |
| `packages/control-plane/test/v06-oci-assignment-owner.test.ts`, `v06-oci-blocked-gateway.test.ts`, `v06-oci-pending-reaper.test.ts` | named baseline oracles in frozen VALIDATION plan | Consume/extend only CQ00 harness, do not relax assertion or modify product tests without explicit pack authorization |
| `packages/admin/test/console-observations.test.ts`, `packages/admin/test/admin.test.ts` | selected Admin behavior/observability oracles | Verify affected route/scanner/health baselines where actual profile admits |
| `scripts/quality/**` | proposed new source-only portable measurement scripts | Builder may create AST, real SQLite, disk and HTTP harness. Keep source-only tooling under this prefix |
| `verify/v0.6.1-baseline/**` | proposed evidence boundary | Store generated safe fixture schema, redacted raw results and exact-SHA tuple metadata |

## Implementation staging and validation
- **Stage 0** controller admission and native dependency readback, version integration SHA/currentness, no unapproved JIT branch.
- **Stage 1** AST portable inventory + deterministic unit tests (Web; no dependency install during #558 preparation).
- **Stage 2** product SqliteStore OCI fixture/measurement scripts + error oracles (Web authors, local executes real SQLite).
- **Stage 3** fs/http stress and timeout probes (Web authors, local executes same-process/socket).
- **Stage 4** local nonroot Node24+pnpm exact-SHA baseline with command exit and failure census; CQ11 will reuse harness, not inherit early PASS as final.
- **Stage 5** review as recommended, and scoped PR to version branch. No product refactor in CQ00.

The `#549` OCI index PR and `#553` contract imports PR remain open; CQ00 measures the **current approved base only**. CQ04/CQ02 must do new delta checks at their own admission time. Do not edit those PR branches under CQ00.

## R2 controller source check
Current binding: 60c442f9cf4e897e16965ba867303ea2f1cae42c. Activation delta changed only the six CQ00 pack files and two activation metadata documents. All product, lock/toolchain, AGENTS, overrides and durable Task Pack source anchors remain identical to 08d23d732db490fb3e9dd5682059803237be20ca. Historical audit coordinates must still be resolved by symbol. Controller regenerated material binding rather than claiming nonmaterial drift.
