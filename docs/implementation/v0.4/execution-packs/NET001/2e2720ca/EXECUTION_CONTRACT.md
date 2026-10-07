# NET001 exact-base execution contract — Gated OCI Runtime Adapter

> **BOUND — authoritative state (Controller reconciliation, 2026-10-02).** This pack is bound to `version/v0.4.0@2e2720caeb6832b0292382dbb2b94709490afd0c` (pack commit `d23ae3e9b15432daf589eb778290371ea2fc8668`; dependency completion RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4, ENV001@2e2720caeb6832b0292382dbb2b94709490afd0c) and is `PACK_CURRENT` for its builder dispatch. Any wording below that calls this pack a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded by this banner. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

**Draft preparation base:** `version/v0.4.0@3a1250e65aa8ef8ee1150c105306ffece7517c0e`, tree `373329be74439ea23277bdf613cc51c27a4d5d3b`. **Not executable:** ENV001 has not merged, so `base_sha`, `base_tree`, the ENV001 completion identity, and merged Environment symbol names remain Controller bind-time facts. Issue `#119`, analysis dispatch `v0.4-NET001-P1`.

Normative authority is W1-R2 NET001: W1-R1 §NET001 at `b418ca97edda627557426fefdc7db75162f69424` plus Amendment A1 §A at `126630d0a96bd2cd77c52cc175af8edf92ce7ce9`. This draft only maps that authority onto the observed repository shape and narrows implementation freedom. `AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION`; risk high; fresh independent exact-SHA review required.

## 1. Required end state

NET001 adds one bounded, consumer-neutral gated OCI execution mechanism. It materializes an exact RT001 `repository@manifest_digest`, creates a trusted inert holder container, installs the complete existing N001/N002 network enforcement onto **that holder-owned network namespace**, verifies ruleset + namespace inode + owner before workload process creation, launches the workload container joined to exactly that namespace, captures bounded output/exit, and tears down exact owned resources. There is no bridge/host/ungated/ProcessRuntime fallback.

The same adapter serves Environment execution identities and the A1 revision-backed Generic Job lane. A revision-backed Job remains owned by the existing Job lifecycle for assignment dedupe/fencing, retry/side-effect authority, status/log/artifact handling, NetworkSpec budget/actions, timeout/abort and storage credentials. NET001 only changes how that lane executes the process. Legacy prebuilt Job routing, wire shape, gate identity/hash/policy and lifecycle outcomes remain regression-identical.

## 2. Fixed semantic kernels (verbatim IDs)

- `NET001-K1`: launch implies exact policy readback, holder namespace inode equality and owner match, all checked after install and before process creation.
- `NET001-K2`: workload container network mode is exactly the recorded holder; no bridge/host/none-without-gate/ProcessRuntime path.
- `NET001-K3`: successful teardown leaves no owned workload container/process, gate or holder, and absence is verified.
- `NET001-K4`: identical legacy Job inputs preserve gate identity/hash/policy outputs.
- `NET001-K5`: workload env/mounts contain no CP/agent token, registry credential or container-runtime socket.
- `NET001-K6`: revision-backed Job launch executes the RT001 projection manifest digest and satisfies K1 before process creation.
- `NET001-K7`: absent/incompatible gated-OCI capability or missing holder causes typed refusal before RUNNING, never ProcessRuntime/ungated execution.
- `NET001-K8`: identical legacy prebuilt Job inputs preserve dedupe, retry/side-effect authority, status, logs, artifacts, gate identity/hash and network outcomes.

## 3. Base-specific mapping and constraints

### 3.1 RT001 consumption is read-only

At the preparation base `packages/contracts/src/runtime-revision.ts` exports `RUNTIME_REVISION_CONTRACT_VERSION = 0.4.0-rt001-r1`, `RuntimeConsumerKindSchema` with `job|environment`, `RuntimeConsumerReferenceSchema`, and consumer-neutral `projectRuntimeRevision(...)` returning the legacy `RuntimeRef`. NET001 consumes these facts; S0 is closed. A required change to RT001 is `TASK_PACK_DEFECT`, not a local edit.

ENV001 merged names are deliberately **not guessed**. At binding the Controller records the exact contract file/blob and the owner/execution/envelope/capability symbols NET001 consumes. If the merged ENV001 contract cannot represent the required Environment execution/owner identity or gated-OCI capability without changing W0 contracts, binding stops under Amendment A1 contingency and routes to #110.

### 3.2 Add a separate OCI adapter; do not weaken legacy runtimes

`packages/node-agent/src/runtime.ts` currently exports `ContainerRuntime`, `ProcessRuntime`, `CliContainerRuntime`, `DockerRuntime` and `ContainerdRuntime`; the legacy CLI runtime defaults to bridge networking and performs broad label cleanup. Treat this file as a material read-only compatibility input for NET001. Implement the NET001 adapter as a cohesive separate module (`src/oci-gated-runtime.ts` is the draft placement) with exact-owned container IDs and holder IDs. Do not repurpose the legacy DockerRuntime into a gated runtime and do not inherit its broad cleanup behavior for NET001 resources.

The adapter contract is:

1. `materialize(projection)` — resolve/pull exact `repository@manifest_digest`; registry credentials are scoped to the pull and never copied into workload env or mounts. Positively verify the local materialization is for the requested immutable manifest.
2. `createHolder(identity)` — create an inert trusted holder with no workload command authority; return exact holder container ID plus a namespace target containing a stable namespace inode and owner identity.
3. `install(target, NetworkSpec)` — attach the complete existing N001 compiler/readback/proxy/budget/watchdog enforcement to the holder namespace through the namespace-target seam.
4. `verify(target)` — fresh ruleset readback equals intended policy; actual namespace inode equals the recorded holder inode; target owner equals the recorded consumer identity. Any mismatch refuses before workload process creation.
5. `launch(...)` — Docker/OCI workload joins **exactly** the recorded holder network namespace (e.g. Docker container network mode targeting that holder), mounts exactly the owner-local workspace root at `/workspace`, uses `/workspace` as default workdir, exposes no NET_ADMIN/privileged/host socket/extra host mounts, and carries scrubbed env only.
6. `collect` — bounded stdout/stderr/exit; Job lifecycle continues to own status/log/artifact semantics for the revision-backed Job lane.
7. `teardown` — stop/reap exact owned workload containers and descendants, cut/remove gate and holder, verify absence. No broad label scan is completion evidence.

### 3.3 Namespace-target seam is additive

`packages/network/src/job-gate.ts` currently models `JobGateIdentity`, deterministic per-job namespace naming, compiler output and exact ruleset expectations. `packages/network/src/gate-runtime.ts` currently `prepare(...)` creates/deletes its own netns and veth before verify/admit. NET001 must add an **additive target seam** for a pre-existing trusted holder namespace. The legacy `GateRuntime.prepare(...)` behavior and compiler outputs for identical Job input remain unchanged (K4/K8).

The target seam must carry enough facts to verify, not merely trust: holder container ID, namespace handle/name usable by the host executor, observed namespace inode, and typed workload owner identity. Installation must still execute the same policy compiler, exact readback verifier, proxy/resolver readiness, budget monitor and watchdog semantics. It may adapt installation commands to the target namespace, but it may not fork/reimplement weaker policy semantics.

`gate-watchdog.ts` remains part of the required complete gate. The bound L3 must show how the watchdog independently identifies/cuts the holder-target gate after agent heartbeat loss, including crash discoverability by exact owned identity. If a target seam cannot preserve the independent watchdog behavior, stop as `ARCHITECTURE_CONTRADICTION` rather than omitting it.

### 3.4 JobRunner change is additive only

At the preparation base `packages/node-agent/src/runner.ts` exports `JobRunner`; its current gate boundary refuses any gated run whose runtime is not `ProcessRuntime`, then uses `gate.processPrefix` for `ip netns exec`. A1 replaces that limitation only for a **revision-backed Job** selected for the gated-OCI capability. The branch must be explicit and fail closed:

- legacy prebuilt Job -> existing path unchanged;
- revision-backed Job + compatible gated-OCI capability -> adapter path;
- revision-backed Job + absent/incompatible capability or missing holder -> typed refusal before `Running` with zero workload process;
- no fallback to legacy `ProcessRuntime`, bridge, host, or ungated Docker/containerd.

The Job admission ledger, assignment fingerprinting, stale epoch/attempt fences, LogStreamer, artifact collection, network budget ownership and terminal status behavior stay authoritative and must not be duplicated inside the adapter.

### 3.5 Production composition / S3

`packages/node-agent/src/main.ts` currently constructs the mandatory `GateRuntime`/`ProductionGateBoundary` and injects it into `JobRunner`. NET001 may make the minimal additive registration/composition edit needed to expose the gated-OCI adapter in the S3 slot, but only after the Controller confirms NET001 is the live S3 holder at binding. No root manifest/lockfile change and no new package/dependency are expected: `@ecf/node-agent` already depends on `@ecf/network` and Node builtins are sufficient. A dependency/package need is `EXECUTION_PACK_INVALID`/Controller rebind territory, not Builder scope expansion.

WIR001 owns assembled capability-selected system routing; NET001 must expose the bounded capability/adapter seam it needs but must not implement control-plane scheduling or WIR001 registration policy.

## 4. Required gates and evidence

All unit/type/full-suite gates run on final code commit C; evidence is committed in a following evidence-only commit E under `verify/v0.4-net001/**`, following the project evidence binding convention.

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/network typecheck
pnpm --filter @ecf/node-agent typecheck
pnpm exec vitest run --project @ecf/network
pnpm exec vitest run --project @ecf/node-agent
pnpm typecheck
pnpm test
```

Real tuple is WSL Ubuntu with Docker `29.1.3`, nft `1.1.6`, and privileged netns/nft commands via `wsl -u root` as authorized on #110. Record exact kernel, Node/pnpm, Docker client/server, nft and iproute2 identities; exact tested SHA/tree; sanitized commands; holder ID + namespace inode; intended policy + exact readback; requested and executed digest evidence; all real positive/negative/failure oracle results; teardown absence proof. A missing real tuple is `BLOCKED`, never replaced by a fake or the historical #107 H4 primitive.

## 5. Stop conditions

Stop and route to #110 with a copy on #119 for: W0 contract change need; missing/contradictory Environment identity; inability to preserve exact N001 compiler/readback/budget/watchdog semantics on the holder target; any fallback requirement; edit outside the bound write set; S3 collision; new package/dependency/root manifest need; material integration drift; or a runtime limitation requiring weaker enforcement. No Product/L2/DAG/Task Pack edit, no Store/API/scheduler/Environment lifecycle implementation, no local redesign.
