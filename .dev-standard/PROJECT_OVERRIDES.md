# runx Project Overrides

This file records project-local execution facts under the pinned AI Development Standard.

## Current branch override — v0.6.3 (2026-10-31; ADS adoption proposal)

- Integration: `version/v0.6.3` from `main@b9e0c953d9bfd5834315012426fd8e10c21bdd7c`. Product #631, #632–#637; scope is a planning subject, NOT Product/L2/DAG Freeze or an accepted Builder Claim.
- Proposed ADS: `kaicreator-mm/ai-development-standard` VERSION 4.18.0 exact `2c395c55569fe2edf3f4135f12d3d069e526d0b7`; becomes effective only after independent adoption review, root verifier and version-branch merge. Current main remains pinned to ADS 4.14.0.
- Effective 4.18 report wire: new `work_item`/`intent`/`event` stay `schema: ads/github/v3`; new `report` MUST use `schema: ads/github/v4` per the pinned `standards/GITHUB_AGENT_INTERACTION_PROTOCOL.md` §16.5 and required report-admission gates. Historic 4.14 v3 reports remain read-only; no retroactive rewrite.
- Existing single adoption-level declaration is still A1_MANUAL_PROTOCOL, below. Do not add another declaration or invent a machine CAS controller.
- v0.6.3 draft PR #638 documents planned L2 and 21 candidate Tasks. No source Task write without native DAG materialization, current JIT pack, accepted Claim, exact-base scope, and required review. Earlier v0.6.1/v0.6.2 “Current” blocks are historical.
- CI: self-hosted Woodpecker only. Windows Node >=24 is suitable for scoped source testing; privileged Linux/NFS/cloud/private SSH/DeepSeek E3 require separately authorized real host.

## Historical branch override — v0.6.1 (2026-10-20)

- Integration: `version/v0.6.1`, Issue #559; 17 leaf tasks and 23 native dependency edges. The immutable planning source is `08d23d732db490fb3e9dd5682059803237be20ca`. Every JIT pack binds to a *later actual integration SHA*. On changed material paths, stop and regenerate/review the pack.
- Toolchain: Node >=24, pnpm@10.15.1, `packages/*`; use frozen-lockfile installs on isolated worktrees; no secrets/cloud calls unless validated via actual environment tuple.
- Version work: small independent PRs targeting the integration branch; per-leaf review/targeted checks; CQ11 full release qualification only after all leaves. Do not merge version to `main` before explicit release verdict.
- Current v0.6 capability qualifications retain their *separate exact tuples*: Q02 NFS two-independent-host and Q03 Cell/NFS host-route missing, Q06 real external ingress missing, no production equivalence inference. The v0.6.1 CQ07/CQ08/CQ09 changes are future work until merged.
- Historical v0.3/0.4/0.5 entries below are version-scoped and must not be read as currently active integration instructions.

## Repository / integration (historical v0.3 base)

- Repository: `kaicreator-mm/runx`
- Default stable branch: `main`
- v0.3 planning/integration branch: `version/v0.3.0`
- Package layout: pnpm TypeScript monorepo; preserve package ownership boundaries and keep `packages/cli` as the composition root.

## Local deterministic validation

- Install: `pnpm install --frozen-lockfile`
- Typecheck: `pnpm typecheck`
- Unit/integration suite: `pnpm test`
- Cloud/provider, image/bootstrap, network-enforcement and production Woodpecker claims require their declared real-environment Validation Tuple; local tests do not substitute for those gates.

## Architecture / release constraints

- Current v0.3 planning baseline is `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`.
- The repository currently does not contain the README-referenced frozen PRD file nor the user-referenced `docs/TASK-BREAKDOWN-PROMPT-v0.3.md`. Missing scope authority must remain explicit and must not be reconstructed by guesswork.
- Existing real-environment evidence may be reused only for the exact behavior and environment it actually proves.
- Worker/cloud credentials and production secrets must never enter Git history, Issue bodies, logs, or validation evidence.
- CI PASS is not a substitute for cloud Critical Journeys / real-provider Validation.

The v0.3 entries above are historical facts of that version and remain valid as history.

## v0.4 execution overrides (historical)

- v0.4 integration/merge target: `version/v0.4.0`; version tracker Issue #110; v0.3 baseline tag `v0.3.0` → `52428a2fdfac78abd11ed4f70525b49b9f71a49e`.
- Task DAG #108 (repository copy `docs/TASK-DAG-v0.4.md`); Task Packs `docs/implementation/v0.4/task-packs/WAVE{0,1,2,3}-R1.md`; JIT Execution Packs `docs/implementation/v0.4/execution-packs/<TASK>/<base8>/` (repository-retained, `package_excluded: true`; this project keeps them under `docs/` instead of `.agent/execution/`).
- Dispatch transport and claim admission: `docs/implementation/v0.4/DISPATCH-PROTOCOL-v0.4.md`. Claim admission model is `SINGLE_WRITER_ADMISSION` with the Controller as the only writer that creates, assigns and supersedes dispatches; a dispatch names exactly one eligible operator.
- Evidence: `verify/v0.4-<task>/<run-id>/` raw `.txt` + `SHA256SUMS` over committed blob bytes (root `.gitignore` ignores `*.log`).
- Known Windows autocrlf side effect: `pnpm test` rewrites `packages/network/test/__snapshots__/gateway-config.test.ts.snap` EOL-only; restore before commit, never commit it.
- Merge to `version/v0.4.0` requires review per Task Pack policy plus an explicit merge authorization recorded on #110; no worker merges.

## v0.5 integration / L2 Freeze overrides

- Authoritative v0.5 integration branch: `version/v0.5.0`.
- v0.5 branch root / successor baseline: `0306ea16549ac1497969f3fcff88de885c6ffdc0`; baseline kind: `ACTIVE_INTEGRATION_HEAD` from live `version/v0.4.0` at Issue #164 execution.
- Frozen Product blob: `43e4b685799aa2f6088101ba259c23c2562f5be9`; Product Freeze #156.
- Frozen L2 source: PR #158 exact HEAD `479a8e8111019a51136b38185a7209580a89dbe6`, tree `71ff6093d40dcf2d2420c5864d88889e543978ec`, blob `a5d2ccff33ca15e1564b7cc42666cccb86368830`; Fresh Re-Review #163 = `PASS_FOR_L2_FREEZE`.
- Exact repository planning checkpoint on `version/v0.5.0`: `c66578a4716367fcf2b4392daa004311891575bd`; L2 Freeze record: `docs/implementation/v0.5/L2-FREEZE-v0.5.md`.
- Forward-sync gate: `REQUIRED_BEFORE_FIRST_V05_IMPLEMENTATION_MERGE`. Before the first v0.5 production implementation merge, reconcile later v0.4 changes into v0.5 and recheck affected Product/L2 currentness.
- Merge authority remains Controller-governed. This L2 Freeze checkpoint authorizes only starting the separate v0.5 Task DAG stage; it does not authorize Task Packs, Builder dispatch, production implementation, production merge, Release Qualification, or FastDev archival.

## v0.6 W5 real-environment validation overrides (from Q01–Q06 E3, 2026-10-12)

Source baseline for all facts below: `planning/v0.6-task-dag@676fbc1` (tree `bccda13`).
General container/cloud/harness rules live in the workspace AGENTS.md
(真实环境 E3 执行经验) and kaicreator-mm/ai-development-standard#1087;
only runx-product-specific facts are recorded here.

### Real-composition entry points proven in real E3

- CP real deployment: `makeHarness({ effectiveTenant, principalChannel: { secret } }, { v06DeploymentDomain })` + `cp.api.listen()` on a real TCP socket; v0.6 command/query routes via `V06_ROUTE_PATHS` (`control-plane/src/api.ts`); Admin signed transport goes through `/v1/application/invoke` registered on the same app.
- JobSpec inputs are zod default-strip: negative probes smuggling forbidden strings through `makeSpec` overrides are silently stripped — feed raw command `input` instead (the authority scan runs before any handler schema).
- nft gate install (`createV06BuildKitLinuxInstallPorts`): the profile's `source_policy_revision` MUST be the real digest `policyRevisionDigest(compileEgressPolicy(spec), topology, enforcer)` — a hand-written string installs the gate but makes `observe()` return a silent null receipt. `topology.seq` schema cap is 250. Holder containers need the exact `ecf.net001.*` labels; GateRuntime wants an injected `dnsProbe` when `resolverIps` is set.
- v0.6 product records: `createV06ProductRecord` is create-only (same id with a changed payload conflicts); state rollover (e.g. ingress epoch) must go through `compareAndSwapV06ProductRecord`.
- Guard currentness: the route plan pinned at the guard must equal the CP record field-by-field including `expires_at`/`receipt_nonce` — pin constants on both ends, never `Date.now()` on each side. `createAdminServer` runtime handles (e.g. `sshKeys`) are injectable and the settings page calls `list` too.
- S01 fence E3 topology: Ganesha with `Access_Type = NONE` at export level + a CLIENT block granting RW (narrowing = change the CLIENT list only); `Lease_Lifetime/Grace_Period = 15s` makes crash-restart revocation demonstrable in bounded time.

### Aliyun provider facts (validated tuple on the provided test account)

- Working combo (Q04, 2026-10): region `cn-wulanchabu`, zone `cn-wulanchabu-d`, `ecs.e-c1m2.large` spot (SpotAsPriceGo), image `ubuntu_24_04_x64_20G_alibase_*.vhd`, system disk `cloud_essd_entry` 20G (resulting image 40GB). Classic types (c5/c6/g6) reject all four disk categories in this zone; c7a/g7a are RAM-denied.
- This account's RAM denies `AllocateEipAddress` and `DeleteBucket`; spot instances have no public egress. Artifact transport that works: OSS bucket + presigned GET over the `*-internal` endpoint, sha256 verified on the VM (same shape as the I001 chain).
- Cloud Assistant specifics (RunCommand/DescribeInvocationResults/`Success`/`InstanceId.1`) are in the workspace AGENTS.md cloud section.

### Qualification scope (do not promote local proofs to release PASS)

- Q01 #356 and Q04 #359 have a bounded `QUALIFIED` terminal for the recorded security/API and Aliyun image chain respectively. Q02 #357 is `BLOCKED_MISSING_EVIDENCE` for **two independent real hosts** (the local NFS fence uses two containers on one WSL2 kernel). Q03 #358 is `BLOCKED_MISSING_EVIDENCE` for the separate **Cell/NFS host-route** (the BuildKit/job namespace proxy probes passed). Q06 #360 is `BLOCKED_MISSING_EVIDENCE` for the real **external ingress provider + domain** (local guard probes passed). Treat all gaps as restricted modes and Q07 HOLD where frozen P0 journeys depend on them; do not infer a complete four-cell equivalence or release PASS.
- For OSS presigned download probes, never log raw query-string credentials (including `OSSAccessKeyId` and `Signature`) or include them in tracked events/README/terminal comments. Evidence PR #408 required redaction of a historical logged URL; committed sanitized successor protects future runs. Avoid `set -x` for any command containing temporary signed URLs, and apply redaction **before** durable logging.

### v0.6 W5 E3 operational notes

- `test/store-single-active.test.ts`(D003 域,T02/T08)对机器负载敏感:全量并行下偶发
  1F(真实多进程 SQLite 锁定时),隔离重跑该文件 + 全量重跑即可恢复;X01 R1 与 Q01 E3
  两轮均遇此形态,已两次作为负载 flake 披露。判定要点:失败用例在 T02/T08 间漂移、
  涉事文件是 base 既有且 v0.6 未触碰的 D003 域。
- 在工位运行 v0.6 E3 harness(相对路径 import 产品 TS)前需 `pnpm install`:产品包
  内部 bare import(@ecf/contracts 等)靠各包 node_modules 解析;validator 虽是只读
  角色,凡执行代码(含 harness)即属"要跑测试"情形,允许安装(热店 ~10s)。
- v0.6 Q 任务证据目录形态(经 #356–#360 终态采纳):`verify/v0.6-<domain>/` 下
  `events.ndjson`(逐步流水)+ `e3-result.json`(汇总)+ `README.md`(绑定/拓扑/oracle
  表/披露)+ 命名套件日志;驱动脚本(.mts)随证据入库以便复跑。

## v0.6 execution overrides (Q05 lessons, 2026-10-13)

- Authoritative v0.6 planning/validation branch: `planning/v0.6-task-dag` (DAG Freeze #339 at `48aaace`; Q05 **partial-matrix diagnostic** evidence PR #410 bound to `fa4c2fa`, tree `73c119be`).
- Authorized WSL E3 host tuple drift: kernel is now `6.18.54.1-microsoft-standard-WSL2` (WSL auto-updated mid-session from the `6.18.40.1` that Q02/Q03 recorded); dockerd 29.1.3 / nft 1.1.6 / Node v24.21.0 unchanged. Record live `uname -r` per run; do not assume the previously frozen kernel string.
- NFS-Ganesha fixture recipe (Q05; matches the Q02 locally verified V4.3 + 15s lease/grace model (Q02 cross-physical-host gate remains blocked)): base `ubuntu:24.04` + `nfs-ganesha` **+ `nfs-ganesha-vfs`** (the VFS FSAL is a separate Ubuntu package — without it the server logs `NFS SERVER INITIALIZED` with ZERO exports) + `rpcbind`; container needs an explicit `sleep infinity` command (base CMD exits under `-d`); container-internal apt/apk must use the aliyun mirror (`dl-cdn.alpinelinux.org` unreachable from this engine's containers); start chain `rpcbind; mkdir exports; ganesha.nfsd -F -f <conf>`, and clear `/var/run/ganesha/*.pid` before a crash-restart. Q02's evidence dir lacks this recipe (reproducibility gap — rediscovered at 4 build iterations in Q05).
- E3 docker-network /24 allocations on the shared WSL engine so far: `172.31.201.0/24` (Q02), `172.31.202.0/24` (Q05). Pick a fresh /24 per E3 to avoid collisions; also the DNS fixture convention `10.220.53.1/32` on `lo` (NET001 tuple) must be added/removed by the harness.
- Post-crash NFS client hazard (Q05 B5 follow-up): after a Ganesha crash-restart, writes through OTHER healthy hard mounts on the same client can block in D state indefinitely (`probestub_svc_tls_unavailable` wchan); only `umount -f -l` clears it. Capture all healthy-server metrics BEFORE fault injection; read back server-side (`docker exec`) afterwards, never through the disturbed client.
- Known local-gate red (pre-existing, posture-dependent): `control-plane test/store-single-active.test.ts` T08 READONLY leg fails as Linux root and on Windows (`chmod 444` bypassed → expected `SQLITE_READONLY(8)` never surfaces, errcode reads NaN) and **passes as non-root uid 1000 on the same tree** (the supported Linux-local validation posture; this does not prove CI ran). Present at least since `676fbc1`. Owning concern: K01/D003 store — validators are source read-only, must not patch it, and must disclose it instead of blocking or silently rerolling.
- WSL non-install-user `pnpm exec` self-bootstraps pnpm from registry.npmjs.org (unreachable from WSL) and fails; run `node node_modules/vitest/vitest.mjs <paths>` directly or `export npm_config_registry=https://registry.npmmirror.com` first.


## Historical branch override — v0.6.2 (2026-10-25, frozen planning)

- Integration: `version/v0.6.2` from baseline `main@9b4328d76751d56bf54dc964034b34f816bd61a8`. Version tracker: Issue #603 (milestone 3). Sole product scope: `docs/implementation/v0.6.2/SCOPE.md` (v0.6.1 review findings driven to completion; no scope growth). Standard: ADS 4.14.0 at `584512e8566408bed479192753c12a036309d277`.
- Planning set: `docs/implementation/v0.6.2/{ARCHITECTURE,TASK-PACKS,TASK-DAG,VALIDATION}.md` — FROZEN, dispatchable only after native Issue dependency materialization/readback and exact-base execution handoff. 12 tasks (T01–T12); T01–T07 parallel from the same baseline except T06←T01; T08←T04, T09←T01+T06, T10←T02+T03+T04+T06+T07, T11←T08+T10, T12←all. All source tasks and T12 are review:required, validation scope=concern; integration/closure is controller-owned. Merge target for every task: `version/v0.6.2`; no worker merges, no local main promotion.
- Reusable review PRs #535–#539 are content input only — old SHAs are never merged or cited as new-SHA PASS. Real cloud/systemd/public-exposure gates stay NOT_RUN/BLOCKED without actual authorized execution; never default-skipped. Final gates: Windows dev profile + Linux nonroot × Node 24.21.0/pnpm 10.15.1; exact-SHA/exit-code evidence rules per VALIDATION.md. No execution is claimed by this planning.

## v0.6.1 planning — ADS v4.14.0 adoption (pending review and activation)

- v4.adoption_level: A1_MANUAL_PROTOCOL

- Source identity: kaicreator-mm/ai-development-standard 4.14.0 at 584512e8566408bed479192753c12a036309d277. This pins a precise candidate source; publication/tag/release status is NOT established by a VERSION file or a changelog entry. Pre-merge activation verification remains required.
- v4 compatibility mode: A1 manual GitHub-native facts, no new reducer, scheduler, multi-agent CAS service, identity credential gate or required CI workflow. For this historical ADS 4.14 scope only, newly created Issue/intent/event/report publications used ads/github/v3; those v3 report and other records remain historical/in-flight under their originally pinned standard, not authoritative instructions for v0.6.3. This line MUST NOT be applied to new 4.18 report publications.
- Planning authority: Issue #556 and docs/implementation/v0.6.1/PLANNING-GATE.md + TASK-DAG.md + TASK-PACKS.md. Earlier v0.3/v0.4/v0.5/v0.6 notes above remain historical and are not overwritten. v0.6.1 plan remains proposed until independent planning review and local-controller acceptance; no implementation task READY or execution dispatch is authorized by this pin proposal.
- Integration proposal: Version Branch Mode (version/v0.6.1), created only after the planning gate is accepted. Short task/fix branches target this integration branch. The planning PR targets main by design; no premature integration branch or automatic main merge.
- Validation execution: repository deterministic unit/typecheck and docs-only gates are distinct from Linux nonroot / Node >=24 (target Node 24.21.0, pnpm 10.15.1) product gates. For CQ00 the ChatGPT Web Builder owns source-only baseline/benchmark harness scripts; only the local validator may assert real Linux/environment baselines and exact-SHA closure. CI waiver where actually allowed does not waive mandatory Validation.
- Review rules: planning Review required; per-leaf Review Policy in TASK-PACKS.md. Role/operator attribution is self-declared, never deduced from GitHub transport account. Architecture/security/permission decisions use required independent context as needed.
- Required gate authority: v0.6.1 planning source and exact existing runx authorities; Release Qualification, capability tuples and source packaging are separately decided after integration. No historical test PASS is inherited on a changed SHA.
- Compatibility exception: CQ07 storage-wide disk summary is deployment-admin only unless trustworthy tenant isolation is proved; viewer/operator have no such summary. Report visibility retains prior rules. This exception requires explicit UI/API negative tests and operational documentation, not mechanical file movement.
- Secrets/side effects: only the local environment may hold cloud credentials. No cloud API, paid resources, product/source/lock/config/CI/root-tool modifications are authorized by Issue #556.
