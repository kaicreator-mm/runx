# runx Documentation / Current Evidence (v0.6.1 work in progress)

**Current authority:** GitHub [version #559](https://github.com/kaicreator-mm/runx/issues/559) and [CQ11 #576](https://github.com/kaicreator-mm/runx/issues/576) for eventual Release Verdict. Integration `version/v0.6.1`; historical v0.3/v0.4/v0.5 docs remain history and do **not** supersede the current version Task Pack, the live Issue state or the pinned ADS. No claim of `v0.6.1` shipped or release qualified.

## Source-derived toolchain / entrypoints

- Root [package.json](../package.json): `engines.node >=24`, `packageManager pnpm@10.15.1`; [pnpm-workspace.yaml](../pnpm-workspace.yaml): `packages/*`.
- Offline reproducible install `pnpm install --frozen-lockfile` on a disposable nonroot checkout with the pinned runtime. Root scripts: `pnpm typecheck` (`pnpm -r typecheck`), `pnpm test` (`vitest run`); focused `node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/<case>.test.ts` only if that config/test exists at the tested SHA.
- Composition is `packages/cli/src/main.ts`; package responsibility owners are [ARCHITECTURE.md](ARCHITECTURE.md) and source. Neither a successful static test nor a client UI response proves real provider/effect qualification.
- CQ00 baseline instrumentation [#560](https://github.com/kaicreator-mm/runx/issues/560) passed real Linux nonroot Node24 at `20a4a1ec1acf66c0e362de2953b3635439914ee0`, integrated to the version branch at `801c1b53473428ebef9e30d054ba52281c075d9b`. It **records** unfixed CQ04/CQ07 baselines; it does not fix them.

## Status support matrix — four independent judgments

`Not observed`, `Unqualified`, `Blocked` and `NOT_RUN` are distinct. This table is version-scoped to the pinned sources and live Issues, never an implied production declaration.

| Capability | Configuration | Observed health | Qualification evidence | Support posture |
|---|---|---|---|---|
| CP (SQLite, single-active) | Node >=24, `node:sqlite`, single active DB | CQ00 direct SQLite benchmarks passed on exact test SHA | CQ00 baseline tooling only; CQ11 integration NOT_RUN | Current source path; not HA or multi-active |
| Admin auth / views | Explicit bootstrap secret, effectiveTenant pin | CQ00 real auth/reports probe passed in disposable Linux | v0.6.1 route-level full qualification NOT_RUN | Existing authenticated views only; no blanket new admin privilege |
| OCI candidate lookup | Store revision dataset and assigned tenant/deployment | CQ00 R=10,000 full-table scan and TEMP ORDER BY observed | CQ04 #565 still planned; no optimization PASS | Existing semantics only; benchmark hotspot open |
| Storage-wide Admin inspection | Current source hardcodes `/var/lib/ecf/storage` | CQ00 fixture expected 10001 artifacts, Admin showed 0 | CQ07A #571 NOT_RUN | Current behavior incomplete; new storage-wide aggregate must be **deployment admin only** |
| Report inspection | Configured `reportsDir` | CQ00 authenticated report path exercised | CQ07B #572 async bounds NOT_RUN | Retain existing report authorization; cannot inherit storage admin-only exception |
| Listener reachability | Listener endpoint configured for CQ08 | Refused listener test available in CQ00; product remains historical | CQ08 #573 NOT_RUN | Do not claim reachability from elapsed-time heuristic |
| CP transport timeout | Signed/legacy Admin→CP paths | CQ00 bounded slow-response observation | CQ09 #574 full-response deadline NOT_RUN | On timed-out mutation `OUTCOME_UNKNOWN`; **no blind retry** |
| Aliyun image chain | Qualified provider/region/image tuple | Historical Q04 #359 narrow real E3 success | Q04 QUALIFIED **only for recorded tuple** | Never generalize to all providers or images |
| Multi-host NFS fence | Two **independent** physical/VM hosts required | One-kernel containers previously tested | Q02 #357 `BLOCKED_MISSING_EVIDENCE` | Not production qualified |
| Cell/NFS host route | Separate real Cell/NFS host route | Local namespace/proxy evidence incomplete for this route | Q03 #358 `BLOCKED_MISSING_EVIDENCE` | Restricted |
| External ingress provider | Real external provider and DNS/domain | Local guard probes only | Q06 #360 `BLOCKED_MISSING_EVIDENCE` | Not production qualified |

## Current v0.6.1 closure

Frozen [Task Packs](implementation/v0.6.1/TASK-PACKS.md), [Task DAG](implementation/v0.6.1/TASK-DAG.md), [validation plan](implementation/v0.6.1/VALIDATION.md). Issue #559 is live; this document is a source-derived snapshot, not a second task status store. CQ11 will separately report **quality closure**, **capability qualification**, **release verdict** using exact candidate SHA/tree and true environment tuples.

## Historical documents

- [v0.3 product scope](PRD-v0.3-SCOPE-AUTHORITY.md); [historical v0.3 release qualification](implementation/v0.3/RELEASE-QUALIFICATION-v0.3.md)
- [older architecture map](ARCHITECTURE.md), [operations](OPERATIONS.md), [conventions](CONVENTIONS.md), [usage](USAGE.md)
- Legacy `ephemeral-compute-fabric-prd-v0.2-frozen.md` and `TASK-BREAKDOWN-PROMPT-v0.3.md` are **not present** in this repository. Do not invent their contents.
