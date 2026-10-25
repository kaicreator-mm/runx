# runx Documentation / Current Evidence (v0.6.2 work in progress)

**Current authority:** GitHub [version Issue #603](https://github.com/kaicreator-mm/runx/issues/603) for the v0.6.2 version tracker; frozen [v0.6.2 Task Packs](implementation/v0.6.2/TASK-PACKS.md), [Validation Plan](implementation/v0.6.2/VALIDATION.md), [Review Findings](implementation/v0.6.2/REVIEW-FINDINGS.md), the T12 [Regression Map](implementation/v0.6.2/REGRESSION-MAP.md) and the authorized [Singapore real-environment record](implementation/v0.6.2/REAL-ENVIRONMENT.md). Integration target `version/v0.6.2`; historical v0.3/v0.6.1 docs remain history and do **not** supersede the current version Task Pack, the live Issue state or the pinned ADS. No claim of `v0.6.2` shipped or release qualified.

## Source-derived toolchain / entrypoints

- Root [package.json](../package.json): `engines.node >=24`, `packageManager pnpm@10.15.1`; [pnpm-workspace.yaml](../pnpm-workspace.yaml): `packages/*`.
- Offline reproducible install `pnpm install --frozen-lockfile` on a disposable nonroot checkout with the pinned runtime. Root scripts: `pnpm typecheck` (`pnpm -r typecheck`); `pnpm test` runs the platform-matched profile via `scripts/test-profile.mjs` — `pnpm run test:linux` (full: every package suite + quality TS CQ00 + CQ10 node:test suites + contracts import guard + restricted launcher + file-backed SQLite `RUNX_ENV002_FILE_SQLITE=1` leg) or `pnpm run test:windows` (Windows-matching suites + the SAME file-backed SQLite leg; POSIX-only tests are individually visible declared platform skips, never deleted or hidden; only the restricted launcher is NOT_RUN on Windows). CI (`.woodpecker/v06-release-regression.yaml`) fires on real `main` + `version/v0.6.2` and runs the Linux profile with pinned Node 24.21.0 / pnpm 10.15.1 and real per-command exit codes.
- Composition is `packages/cli/src/main.ts`; package responsibility owners are [ARCHITECTURE.md](ARCHITECTURE.md) and source. Neither a successful static test nor a client UI response proves real provider/effect qualification.
- CQ00 baseline instrumentation [#560](https://github.com/kaicreator-mm/runx/issues/560) passed real Linux nonroot Node24 at `20a4a1ec1acf66c0e362de2953b3635439914ee0`, integrated to the version branch at `801c1b53473428ebef9e30d054ba52281c075d9b`. It **records** unfixed CQ04/CQ07 baselines; it does not fix them.

## Current v0.6.2 status — four independent judgments

`Not observed`, `Unqualified`, `Blocked` and `NOT_RUN` are distinct. This table is version-scoped to the pinned sources and live Issues, never an implied production declaration.

| Judgment | State (v0.6.2 pre-merge, T12 HEAD) |
|---|---|
| **Source completion** | Task packs T01–T12 implemented on `version/v0.6.2` integration branch (admin security, app-protocol tenancy, acquire recovery, service lifecycle, woodpecker/relay, storage bounds, SSH composition, worker execution, admin/store/runtime structure, quality-CI-docs). |
| **Deterministic validation** | Platform profiles (`pnpm test` / `test:linux` / `test:windows`); findings→regression mapping in [REGRESSION-MAP](implementation/v0.6.2/REGRESSION-MAP.md); contracts deep-import guard green on real tree and red on planted fixtures. Full Linux nonroot profile on the integrated SHA: controller-owned closure gate. |
| **Real-environment qualification** | Authorized Singapore spot E3 is complete: Tencent BF1/SA2 are PARTIAL PASS (provider/guest/replay/release, with ActionTimer `unsupported`); after balance recovery Aliyun is PARTIAL PASS (provider/guest/replay/AutoReleaseTime renewal/release, with stock-refusal and timestamp fixes verified). All three resource sets have zero residue. See [REAL-ENVIRONMENT](implementation/v0.6.2/REAL-ENVIRONMENT.md). Public ingress/EIP, multi-host NFS/host-route, full privileged SSH composition and the sweeper/reaper fallback remain **NOT_RUN/BLOCKED**. |
| **RELEASE** | Not declared. Separate controller/release-authority decision on an exact candidate SHA after closure. |

### Capability support matrix (v0.6.1-cycle observations; health/qualification per capability, unchanged)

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

## Current v0.6.2 closure inputs

Frozen [Task Packs](implementation/v0.6.2/TASK-PACKS.md), [Task DAG](implementation/v0.6.2/TASK-DAG.md), [validation plan](implementation/v0.6.2/VALIDATION.md), [review findings register](implementation/v0.6.2/REVIEW-FINDINGS.md) and the T12 [regression map](implementation/v0.6.2/REGRESSION-MAP.md). Issue #603 is the live version tracker; this document is a source-derived snapshot, not a second task status store. Quality closure, capability qualification and the release verdict are separate controller-owned reports on exact candidate SHAs and true environment tuples. Historical v0.6.1 closure records remain under [implementation/v0.6.1/](implementation/v0.6.1/).

## Historical documents

- [v0.3 product scope](PRD-v0.3-SCOPE-AUTHORITY.md); [historical v0.3 release qualification](implementation/v0.3/RELEASE-QUALIFICATION-v0.3.md)
- [older architecture map](ARCHITECTURE.md), [operations](OPERATIONS.md), [conventions](CONVENTIONS.md), [usage](USAGE.md)
- Legacy `ephemeral-compute-fabric-prd-v0.2-frozen.md` and `TASK-BREAKDOWN-PROMPT-v0.3.md` are **not present** in this repository. Do not invent their contents.
