# runx v0.6.3 — Task Packs Candidate R0

Baseline: `main@b9e0c953d9bfd5834315012426fd8e10c21bdd7c` | target: `version/v0.6.3` | tracker: [#631](https://github.com/kaicreator-mm/runx/issues/631).
**DRAFT / NOT FROZEN.** No Product, L2, DAG, Review, Validation, Release, native Task Claim or cloud-effect PASS is implied.

Each pack is a candidate durable **WHAT**. No Task Issue, Claim, Dispatch, execution authority or validation PASS is asserted. The planned allowed write set includes named exact paths and narrowly scoped test paths; non-existent prospective file names are proposed, not evidence that implementation exists. All PRs target `version/v0.6.3`, exact merged predecessor HEAD, independent review per policy and ADS 4.18 once adopted. Validation scope is concern-targeted; E3 is separate.

## P00 — baseline-ci-failure-triage

- **Parent/product:** #631.
- **Lane:** bootstrap; **blocked_by:** none.
- **Goal:** Diagnose main exact-SHA Woodpecker #121/#122 failures without confusing baseline failure with v0.6.3 source regression.
- **Allowed write set:** `docs/implementation/v0.6.3/BASELINE-CI.md`, `.woodpecker/v06-release-regression.yaml` (only version/v0.6.3 event/branch currentness and proven CI failures, no weakened tests or check skips).
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Record exact pipeline, runner, failure stage, reproduction and correction owner; repair the v0.6.3 push filter and the shell's own branch guard (currently both allow only main and version/v0.6.2), without weakening Linux/nonroot tests; never blindly retry deterministic failures.
- **Required validation/evidence:** GitHub statuses readback + Woodpecker evidence; repair scope separately amended if real CI configuration must change. No unexecuted gate counts as PASS.
- **Review policy:** recommended; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## B01 — admin-provider-only-composition

- **Parent/product:** #631, #635.
- **Lane:** stability; **blocked_by:** none.
- **Goal:** Fix #635: standalone Admin must not create a second active CP/SqliteStore or acquire the live single-active lock.
- **Allowed write set:** `packages/cli/src/commands/admin.ts`, `packages/cli/src/compose.ts`, `packages/cli/test/admin*.test.ts`, `packages/cli/test/compose.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Same config CP+Admin simultaneously healthy, provider-backed pages available, second real CP still refused; no copied admin config.
- **Required validation/evidence:** CLI typecheck; deterministic compose/admin and two-process single-active negatives; Linux systemd-shape E3 separate. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## B02 — bounded-woodpecker-lease-hot-path

- **Parent/product:** #631, #636.
- **Lane:** stability; **blocked_by:** none.
- **Goal:** Fix #636: autoscaler sees bounded live leases, audit uses paged history, terminal GC cannot affect live idempotency.
- **Allowed write set:** `packages/control-plane/src/api.ts`, `packages/control-plane/src/woodpecker.ts`, `packages/control-plane/src/store/leases-repository.ts`, `packages/control-plane/src/store/woodpecker-repository.ts`, `packages/control-plane/src/store/store-contract.ts`, `packages/control-plane/src/store/sqlite.ts`, `packages/control-plane/src/store/schema.ts`, `packages/control-plane/src/store/migrations.ts` (additive v5, terminal archive only), `packages/woodpecker/src/ecf-http.ts`, `packages/control-plane/test/woodpecker.test.ts`, `packages/woodpecker/test/client-http.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Server-side purpose+live-state filtering and stable bounded cursor pages through Store port/facade; no unbounded woodpecker extras and no silent live-page truncation (incomplete page means no acquire/release). Independent audit cursor over terminal rows plus additive migration v5 archive/retention GC that preserves live/idempotent/acquiring/agent mapping. At least 100k terminal fixtures; tick response bounded and no silent release when incomplete. No global client-size-limit increase.
- **Required validation/evidence:** CP/Woodpecker typecheck and focused 100k-fixture + negative tests; production CI E3 separate. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## C01 — typed-cell-effective-config

- **Parent/product:** #631.
- **Lane:** cell; **blocked_by:** none.
- **Goal:** One strict effective Cell/Worker/Runtime/Scaling schema and legacy migration with immutable launch-plan revision, redacted diagnostics.
- **Allowed write set:** `packages/contracts/src/cell-profile.ts`, `packages/contracts/src/index.ts`, `packages/cli/src/config.ts`, `packages/contracts/test/cell-profile.test.ts`, `packages/cli/test/cell-config.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Reject unknown fields, camel/snake drift, loopback gRPC, missing subnet/SG, incompatible topology and untrusted SecretRef; old supported config migrates deterministically.
- **Required validation/evidence:** contracts/CLI typecheck and schema positive/negative fixtures. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## C02 — network-proxy-cell-topology

- **Parent/product:** #631.
- **Lane:** cell; **blocked_by:** C01.
- **Goal:** Cell topology determines VM network/VPC/vSwitch, proxy listeners, worker env and scoped SG reconciliation, not independent provider defaults.
- **Allowed write set:** `packages/control-plane/src/launch.ts`, `packages/control-plane/src/cell-network.ts`, `packages/provider-aliyun/src/ops.ts`, `packages/provider-aliyun/src/lifecycle.ts`, `packages/network/src/cell-proxy.ts`, `packages/provider-aliyun/test/cell-network.test.ts`, `packages/network/test/cell-proxy.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** A configured extra proxy port changes listeners/worker env/SG/probe without source edit; no public-open rules or shared-SG per-lease deletion; egress none/internal preserved.
- **Required validation/evidence:** provider/network/CP typecheck + fake cloud/route SG diff negatives. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## C03 — bootstrap-and-execution-readiness

- **Parent/product:** #631.
- **Lane:** cell; **blocked_by:** C01, C02, B02.
- **Goal:** Unify elastic/pool renderer; apply proxy before first download; hard-gate agent admission on Cell/network/runtime capability checks.
- **Allowed write set:** `packages/control-plane/src/woodpecker.ts`, `packages/control-plane/src/worker-readiness.ts`, `packages/woodpecker/src/bootstrap.ts`, `packages/control-plane/test/worker-readiness.test.ts`, `packages/woodpecker/test/bootstrap.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Agent cannot claim Woodpecker work before HTTPS CONNECT + controller TCP + runtime probes pass; proxy failure yields typed stage + circuit backoff; no bootstrap secret leak.
- **Required validation/evidence:** CP/Woodpecker typecheck + fake bootstrap/probe and fail-closed negatives; real clone E3 separate. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## C04 — cell-label-aware-autoscaler

- **Parent/product:** #631.
- **Lane:** cell; **blocked_by:** C01.
- **Goal:** Selector/worker label-aware pending and running demand, per-Cell capacity and idle release.
- **Allowed write set:** `packages/woodpecker/src/client.ts`, `packages/woodpecker/src/scaler.ts`, `packages/woodpecker/src/types.ts`, `packages/cli/src/commands/woodpecker.ts`, `packages/woodpecker/test/scaler.test.ts`, `packages/woodpecker/test/client.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Local/foreign Cell jobs cannot cause paid acquire or block idle release; backend/cell/managed-by capability matches are proven from job data; no global running lock.
- **Required validation/evidence:** Woodpecker/CLI typecheck + label-positive/negative and idle-release test. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## C05 — admin-effective-config-and-lifecycle

- **Parent/product:** #631.
- **Lane:** cell; **blocked_by:** C01, B01.
- **Goal:** Admin, CLI and CP share config authority and secret refs; distinguish acquisition/ready/lease/idle/reconcile/backoff clocks.
- **Allowed write set:** `packages/cli/src/commands/admin.ts`, `packages/cli/src/compose.ts`, `packages/cli/src/cell-compose.ts`, `packages/cli/test/cell-compose.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** No standalone inert DB overlay; redacted effective configuration; config revision only affects new lease, old snapshots remain releaseable.
- **Required validation/evidence:** CLI typecheck and same-config fake two-process negative suite. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## M01 — standard-mcp-protocol-token

- **Parent/product:** #631, #632.
- **Lane:** mcp; **blocked_by:** none.
- **Goal:** Official pinned SDK, standard Streamable HTTP /mcp and one loopback token; no cloud/provider semantics in MCP package.
- **Allowed write set:** `packages/mcp/package.json`, `packages/mcp/tsconfig.json`, `packages/mcp/src/server.ts`, `packages/mcp/src/index.ts`, `packages/mcp/test/protocol.test.ts`, `pnpm-lock.yaml`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Real SDK Client initialize/tools/list/tools/call over HTTP, invalid bearer refused, graceful stop, bounded body and structured safe output.
- **Required validation/evidence:** MCP package typecheck; official SDK in-memory and HTTP client negative tests. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## M02 — cp-command-query-service-composition

- **Parent/product:** #631, #632.
- **Lane:** mcp; **blocked_by:** M01, C01, C05.
- **Goal:** Compose real CP command/query and persistent operation ports into MCP without direct provider access or redundant authority.
- **Allowed write set:** `packages/cli/src/commands/mcp.ts`, `packages/cli/src/main.ts`, `packages/cli/src/mcp-composition.ts`, `packages/cli/package.json` (workspace @ecf/mcp dependency), `pnpm-lock.yaml` (only workspace link changes after M01), `packages/control-plane/src/server.ts`, `packages/control-plane/src/index.ts` (public composition port only), `packages/mcp/src/ports.ts`, `packages/mcp/test/composition.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Production CP composition works (not only fake tools); fixed trusted deployment, HMAC boundary stays internal, stop/restart leaves underlying effects intact. MCP package must be registered as a real workspace dependency of `@ecf/cli` (manifest/lock consistent), with typed optional tool ports so later M03 image / M04 worker handlers can be implemented independently without concurrent edits to the central CLI composition or MCP server registry.
- **Required validation/evidence:** CLI/CP/MCP typecheck + fake and real-composition in-process integration tests. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## M03 — image-operation-and-revision

- **Parent/product:** #631, #632.
- **Lane:** mcp; **blocked_by:** M02, B02.
- **Goal:** Image build create/status/list uses one CP Store resource-operation journal and existing NodeImageRevision registry, not CLI-only in-memory builds or new AgentImage registry. M03 owns the additive migration v6 (after B02 v5) with one SqliteStore facade and UoW; AgentTask later reuses journal kind, Worker still binds existing Lease.
- **Allowed write set:** `packages/control-plane/src/config.ts`, `packages/control-plane/src/node-image-operations.ts`, `packages/control-plane/src/store/resource-operations-repository.ts`, `packages/contracts/src/runtime.ts` (additive compatible VM Agent capability only), `packages/contracts/test/node-image-revision.test.ts`, `packages/control-plane/src/store/store-contract.ts`, `packages/control-plane/src/store/sqlite.ts`, `packages/control-plane/src/store/schema.ts`, `packages/control-plane/src/store/migrations.ts` (additive v6), `packages/control-plane/src/store/records.ts`, `packages/control-plane/src/store/row-codecs.ts`, `packages/cli/src/node-images.ts`, `packages/mcp/src/tools/image.ts`, `packages/control-plane/test/node-image-operation.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** M03 operation claim by tenant+request key+canonical input fingerprint, typed status/transition, idempotent replay and readback survive process restart under single SqliteStore/UoW and additive v6 upgrade from B02's v5; image READY publication is atomic with its journal terminal transition. Journal supports two limited kinds image_build/agent_task but does not control Cloud acquisition. Existing RT003 build-operation table remains unchanged; image READY immutable and provider/backend/platform/size verified before register. Add only backward-compatible optional Agent capability metadata to the existing NodeImageRevision contract (legacy serialized revisions continue to decode; new unsupported capability rejected during launch). Typed OUTCOME_UNKNOWN and recoverable pending rows.
- **Required validation/evidence:** CP/CLI/MCP typecheck, fake provider restart/replay negatives. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## M04 — worker-lease-operations

- **Parent/product:** #631, #632.
- **Lane:** mcp; **blocked_by:** M02, C02, C03.
- **Goal:** MCP worker create/status/list/release binds to canonical CP Lease/Allocation with TTL+deadman, not a parallel resource state machine.
- **Allowed write set:** `packages/control-plane/src/worker-operations.ts`, `packages/control-plane/src/leases.ts`, `packages/mcp/src/tools/worker.ts`, `packages/control-plane/test/worker-operations.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Authenticated valid image/Cell/capability request yields lease; duplicate request dedupes; timeout UNKNOWN truthful; release idempotent, failure cleanup staged.
- **Required validation/evidence:** CP/MCP typecheck, duplicate/create/restart/release fake provider negatives. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## M05 — ssh-trust-gateway

- **Parent/product:** #631, #632.
- **Lane:** mcp; **blocked_by:** M04, C02.
- **Goal:** Agent supplies SSH user public key; worker reports uniquely generated host key over trusted channel; bounded gateway connection info, no private keys.
- **Allowed write set:** `packages/control-plane/src/worker-ssh.ts`, `packages/mcp/src/tools/ssh.ts`, `packages/cli/src/worker-ssh-gateway.ts`, `packages/control-plane/test/worker-ssh.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Known-hosts pinning, private Worker SSH path and target-constrained Gateway, invalid/unready key refused; no public 22/SSH forwarding shortcut.
- **Required validation/evidence:** CP/CLI/MCP typecheck, SSH trust negative suite; real private SSH E3 separate. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## M06 — orphan-worker-image-sweeper

- **Parent/product:** #631, #632.
- **Lane:** mcp; **blocked_by:** M03, M04, M05.
- **Goal:** Extend existing Sweeper for TTL worker, temporary builder, SSH/EIP/SG orphan cleanup while preserving long-lived registered images.
- **Allowed write set:** `packages/control-plane/src/sweeper.ts`, `packages/control-plane/src/worker-orphan-reconcile.ts`, `packages/control-plane/test/worker-orphan-reconcile.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Bounded sweep, retry/backoff, next-cycle provider-confirmed deletion, no archive deletion; repeated release harmless.
- **Required validation/evidence:** CP typecheck, fake-provider time/jitter/orphan/unknown negatives; live cloud cleanup E3 separate. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## A01 — official-zcode-agent-image

- **Parent/product:** #631, #633.
- **Lane:** agent; **blocked_by:** none.
- **Goal:** Build immutable small Alpine+Node>=24 ZCode headless VM image from verified official AppImage, resolve #634 40GiB provenance/size by provider-level evidence.
- **Allowed write set:** `scripts/image/agent-zcode-build.mjs`, `scripts/image/agent-zcode-provenance.mjs`, `packages/cli/src/agent-image-recipe.ts`, `verify/v0.6.3/agent-image/README.md`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Pinned official artifact/hash, no secrets/host keys in image, fresh boot; distinguish actual root disk, image metadata and snapshot size/cost; preserve original image until separately authorized cleanup.
- **Required validation/evidence:** Node24 build recipe + fake cloud disk-size/size-report fixture; official artifact and cloud E3 require environment. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## A02 — local-sqlite-nfs-snapshot-contract

- **Parent/product:** #631, #633.
- **Lane:** agent; **blocked_by:** none.
- **Goal:** One writer, local live ZCode SQLite WAL with online-consistent snapshot to NFS; independent Tally task/result/audit manifest.
- **Allowed write set:** `packages/contracts/src/agent-state.ts`, `packages/node-agent/src/agent-state/snapshot.ts`, `packages/node-agent/src/agent-state/manifest.ts`, `packages/node-agent/test/agent-state.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Resume from last consistent snapshot after abrupt interruption, INCOMPLETE semantics, monotonic manifest, no keys in NFS, mount UID/RW checked.
- **Required validation/evidence:** Node Agent/contracts typecheck, SQLite checkpoint interruption and atomic manifest negatives; real NFS E3 separate. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## A03 — agent-task-mcp-operations

- **Parent/product:** #631, #633.
- **Lane:** agent; **blocked_by:** A01, A02, M03, M04.
- **Goal:** Tally AgentTask create/status/result consumes the two-kind CP Store operation journal added by M03, canonical CP Lease and pinned ZCode NodeImageRevision; no second AgentTask repository/table or scheduling system.
- **Allowed write set:** `packages/contracts/src/index.ts` (A02 export only; serialized after C01), `packages/control-plane/src/agent-task-service.ts`, `packages/node-agent/src/agent-task-runner.ts` (consume M03 CP Store resource-operation port, no new AgentTask table/migration),, `packages/mcp/src/tools/agent-task.ts`, `packages/control-plane/test/agent-task-service.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Never treat client response loss as unexecuted, persist task/result separately from session DB, typed result pointers and restart recovery.
- **Required validation/evidence:** CP/Node Agent/MCP typechecks + fake headless resume/duplicate/unknown tests. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## A04 — cell-private-agent-state-runtime

- **Parent/product:** #631, #633.
- **Lane:** agent; **blocked_by:** A02, A03, C02, C03, M05.
- **Goal:** Only private Cell NFS/SSH/DeepSeek proxy path, with per-capability ready projection and nonroot NFS mount identity probes.
- **Allowed write set:** `packages/node-agent/src/agent-state/cell-mount.ts`, `packages/cli/src/agent-runtime-cell.ts`, `packages/node-agent/test/agent-cell-readiness.test.ts`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** No public IP/NFS/SSH port, local session DB restored from private NFS snapshot, startup readiness stage covers ZCode + NFS RW + SSH.
- **Required validation/evidence:** CLI/Node Agent typechecks + fake network/mount readiness; real private-network E3 separate. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## V01 — woodpecker-private-clone-e3

- **Parent/product:** #631.
- **Lane:** qualification; **blocked_by:** B01, B02, C02, C03, C04, C05, P00.
- **Goal:** Two independent pending→elastic create→private SHA clone+registry access→idle release cycles, cleanup and cost evidence.
- **Allowed write set:** `verify/v0.6.3/woodpecker/`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Real pending/matched agent, clone exact SHA, agent+ECS no remains, error-injection proxy false ready blocked; production scaler not auto-enabled.
- **Required validation/evidence:** Authorized E3 (real cloud + Woodpecker), no fake PASS. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## V02 — standard-mcp-worker-ssh-e3

- **Parent/product:** #631.
- **Lane:** qualification; **blocked_by:** M03, M04, M05, M06, C05.
- **Goal:** Real standard MCP client creates and queries image, worker/SSH then releases, including one orphan/sweeper and secret audit.
- **Allowed write set:** `verify/v0.6.3/mcp/`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** True initialize/tools/list/tools/call, pinned host key, no public worker, provider verified zero leftovers, long-lived image retained.
- **Required validation/evidence:** Authorized E3 (cloud + live MCP/SSH), no fake PASS. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.

## V03 — zcode-tally-private-resume-e3

- **Parent/product:** #631, #637.
- **Lane:** qualification; **blocked_by:** A01, A02, A03, A04, V02, V01.
- **Goal:** #637 real MCP-driven tally worker A→destroy→worker B restore same ZCode session from private NFS, plus independent crash-recovery proof.
- **Allowed write set:** `verify/v0.6.3/agent-runtime/`.
- **Forbidden:** unrelated product/CP/provider paths; main/release or production config; weaker security or acceptance; live cloud and paid model calls in deterministic tests; other Task's exclusive paths.
- **Acceptance:** Server-side NFS result read, online consistent snapshot hash, actual --resume and task B output, no secrets/temporary cloud leftovers.
- **Required validation/evidence:** Authorized E3 (cloud + NFS + DeepSeek budget), independent Reviewer; never infer from historical tunnels. No unexecuted gate counts as PASS.
- **Review policy:** required; separate independent operator/session and exact PR SHA when performed.
- **Work/execution routing:** WEB for analysis/source/fixture/PR when accepted Claim permits; Woodpecker for executable CI gates; LOCAL only for physical/privileged/network E3 not supported by available tooling. One writer per active claim.


## Pre-dispatch integrity

For every source Task: controller must materialize native Issue dependencies, pin a current Task Pack blob, generate exact-base JIT execution information, read back authorized Claim and ensure all predecessor merges before giving a Builder its exclusive write set. A conceptual planning dependency or this document is not a claim.
