# ENV003 implementation map — DRAFT R1

> Analysis snapshot only: `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`, tree `f4abc27603ddcd53be87fa390b9b7fc1bf87cb69`. Final executable base and every ENV002 identifier are `<BIND_AT_ENV002_MERGE>`.

## 1. Existing seams on the pinned snapshot

### Contracts — consume/extend without duplicating authority

`packages/contracts/src/environment.ts` already exports the Environment domain records and invariants used by ENV003: `EnvironmentSchema`, `RuntimeOwnerSchema`, `EnvironmentExecutionSchema`, `EnvironmentIdleFactsSchema`, `isEnvironmentIdle`, `isExecutionIdle`, `isAllocationTerminal`, `EnvironmentCapabilityDescriptorSchema`, and `negotiateEnvironmentCapability`. `generation` is the owner-generation fence. `RuntimeOwner.agent_incarnation_id` is the incarnation fence. Do not invent `environment_epoch`/`owner_epoch` aliases that can diverge from these frozen fields.

Recommended new Web-owned file: `packages/contracts/src/environment-command.ts` for ENV003 wire-only command/result/envelope schemas. It imports ENV001 types; it does not redefine Environment records or allocation transitions. Final public export is a one-line local addition to `packages/contracts/src/index.ts` if binding confirms that package export is required.

### NET001 reusable runtime — read only

`packages/node-agent/src/oci-gated-runtime.ts` exposes `OciGatedLaneRuntime.prepare/launch/teardown` and Environment-capable owner labels. Owner shape for Environment is already represented by the network contract consumed by `ownerLabels`; use `{ kind: "environment", envId, ownerId, generation }`. `prepare()` owns digest materialization + holder/gate admission; `launch()` owns the bounded workload; `teardown()` proves workload/gate/holder absence. Do not change NET001 semantics unless binding proves an ENV003-specific missing seam; if so stop for Controller adjudication rather than widening silently.

### S2 control-plane composition

`packages/control-plane/src/agent-gateway.ts` anchor text at analysis base:

```text
export interface AgentGatewayDeps {
  store: Store;
  jobs: JobService;
```

and constructor anchor:

```text
  constructor(deps: AgentGatewayDeps) {
    this.store = deps.store;
```

`packages/control-plane/src/server.ts` composition anchor:

```text
  const gateway = new AgentGateway({
    store,
    jobs,
```

ENV003 must add Environment-specific handler/registry delegation without touching existing Job heartbeat/status/terminal semantics.

### S3 node composition

`packages/node-agent/src/runner.ts` has `JobRunner` and `executeRevisionBacked(...)` with verified NET001 teardown. Treat as a reference/material path. Prefer a new Environment runner instead of adding Environment branches to `JobRunner.executeOne`; if binding requires a tiny registration hook, it must be additive and must not alter existing Job flow.

`packages/node-agent/src/main.ts` anchor:

```text
  const runner = new JobRunner(client, runtime, storage, accountant, config, {
    gate,
```

The NET001 `ociGated` creation is currently nested inside this call. ENV003 should compose a distinct Environment owner runner/registry using the same proven adapter class/configuration pattern, not make Environment execution a fake Job.

`packages/node-agent/src/index.ts` exact final anchor block:

```text
export {
  buildWorkloadArgv,
  OciGatedRuntime,
```

Append a new export block after the existing `./oci-gated-runtime.ts` export block; zero deleted lines.

## 2. Provisional ENV003 module shape

These are draft implementation names, subordinate to Controller binding:

- Web/new: `packages/contracts/src/environment-command.ts`
  - `EnvironmentCommandEnvelopeSchema`
  - `EnvironmentCommandSchema` discriminated `prepare_owner | execute`
  - `EnvironmentCommandResultSchema`
  - `EnvironmentQuiescenceResultSchema`
  - immutable command identity hash/dedupe key if needed, reusing existing stable hashing conventions
- Web/new: `packages/control-plane/src/environment-agent-registry.ts`
  - `EnvironmentAgentCommandTransport` — transport-only send port
  - `EnvironmentAgentRegistry` — capability-qualified live-agent lookup/send
  - `EnvironmentResultAdmission` — full-envelope currentness check + one ENV002 transaction seam
- Web/new: `packages/node-agent/src/environment-runner.ts`
  - `deriveEnvironmentWorkspaceRoot(workDir, envId, ownerId, generation)`
  - `EnvironmentOwnerRegistry` — current incarnation + exclusion/dedupe authority
  - `EnvironmentCommandRunner` — prepare/seed/execute/quiesce
- Web/new tests under the owning packages, with oracle IDs in names.
- Web/new: `docs/implementation/v0.4/l3/ENV003_runtime-ownership-fencing.md`.

Exact ENV002 consumed interfaces are intentionally written as `<BIND_AT_ENV002_MERGE>` in this draft. Expected responsibilities, not guessed names: read current Environment+live owner+allocation fence atomically enough for K1; admit one execution; commit fenced execution terminal/ambiguous result; commit READY only from verified owner/digest/root/enforcer facts; mark restart verification required without granting new writer authority; retain rejected stale-result evidence without authoritative mutation.

## 3. Transport split

| Path | Transport | Mutation rule |
|---|---|---|
| `packages/contracts/src/environment-command.ts` | web | new file |
| `packages/control-plane/src/environment-agent-registry.ts` | web | new file |
| `packages/control-plane/test/environment-agent-registry*.test.ts` | web | new files |
| `packages/node-agent/src/environment-runner.ts` | web | new file |
| `packages/node-agent/test/environment-runner*.test.ts` | web | new files |
| `docs/implementation/v0.4/l3/ENV003_runtime-ownership-fencing.md` | web | new file |
| `packages/contracts/src/index.ts` | local | line-local export only; zero deleted lines |
| `packages/control-plane/src/agent-gateway.ts` | local | line-local import/dependency/delegation additions; zero deleted lines |
| `packages/control-plane/src/server.ts` | local | line-local composition additions; zero deleted lines |
| `packages/control-plane/src/index.ts` | local | line-local export block; zero deleted lines |
| `packages/node-agent/src/main.ts` | local | line-local Environment registry/runner composition; zero deleted lines unless Controller rebind explicitly authorizes a mechanical extraction |
| `packages/node-agent/src/index.ts` | local | line-local export block; zero deleted lines |
| `packages/node-agent/src/runner.ts` | local only if binding proves necessary | additive registration/reference hook only; no edits to Job lifecycle/terminal branches; zero deleted lines |
| `verify/v0.4-env003/**` | local validator | evidence only after code SHA C |

If a required change cannot be expressed with this split—especially if `main.ts` needs a non-additive refactor of the inline `ociGated` construction—the Controller must split/rebind the task or assign that bounded edit to a stronger local builder. Web must not whole-file-replace these shared files.

## 4. Mechanical local insertion map

All anchors below must be rechecked after ENV002 merge; changed anchor => stop, do not fuzzy-patch.

### 4.1 `packages/contracts/src/index.ts`

Anchor: the existing export block for `./environment.ts`. Insert immediately after it:

```ts
export * from "./environment-command.ts";
```

If the index does not use star exports at bound state, preserve its exact style and add only the equivalent named export lines; no deletions.

### 4.2 `packages/control-plane/src/agent-gateway.ts`

Import anchor:

```text
import type { EvidenceService } from "./evidence.ts";
```

Insert before/after adjacent service imports, exact shape after binding:

```ts
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";
```

Dependency anchor:

```text
export interface AgentGatewayDeps {
  store: Store;
```

Add one field without changing existing fields:

```ts
  environmentAgents?: EnvironmentAgentRegistry; // required/optional status <BIND_AT_ENV002_MERGE>
```

Class-field anchor:

```text
export class AgentGateway {
  private readonly store: Store;
```

Add:

```ts
  private readonly environmentAgents: EnvironmentAgentRegistry | undefined;
```

Constructor anchor:

```text
    this.store = deps.store;
```

Add:

```ts
    this.environmentAgents = deps.environmentAgents;
```

Any actual Environment send/result methods added to this shared file must be tiny delegators only, e.g. `sendEnvironmentCommand(...) { return this.requireEnvironmentRegistry().send(...); }`; full K1/K2 logic lives in the new registry so direct callers cannot bypass it. Exact signature `<BIND_AT_ENV002_MERGE>`.

### 4.3 `packages/control-plane/src/server.ts`

Import anchor:

```text
import { AgentGateway } from "./agent-gateway.ts";
```

Add import for `EnvironmentAgentRegistry` adjacent to it. Composition anchor:

```text
  const gateway = new AgentGateway({
    store,
    jobs,
```

Before constructing `gateway`, instantiate `environmentAgents` with the bound ENV002 service/store port and a transport adapter `<BIND_AT_ENV002_MERGE>`. Add one property inside the gateway object:

```ts
    environmentAgents,
```

Do not alter scheduler/lease/pool/Job dependencies. Whether `environmentAgents` is exposed on `ControlPlane` is an open Controller decision and must be bound before implementation.

### 4.4 `packages/control-plane/src/index.ts`

Anchor:

```text
export { AgentGateway } from "./agent-gateway.ts";
```

Insert after the AgentGateway export/type block:

```ts
export { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";
export type { EnvironmentAgentCommandTransport, EnvironmentAgentRegistryDeps } from "./environment-agent-registry.ts";
```

Final exported names `<BIND_AT_ENV002_MERGE>` if Controller chooses a different typed-caller boundary.

### 4.5 `packages/node-agent/src/main.ts`

Import anchor:

```text
import { OciGatedRuntime } from "./oci-gated-runtime.ts";
```

Add Environment runner/registry imports immediately after. Composition anchor is the existing `const runner = new JobRunner(...)`. Insert Environment composition immediately before this anchor, using a dedicated `OciGatedRuntime` instance only when `ECF_GATED_OCI_HOLDER_IMAGE` is present; capability absent must make Environment commands refuse typed before filesystem/process mutation. Do not change the legacy `JobRunner` constructor arguments or its NET001 lane behavior in this local edit. Exact inbound command transport hookup remains `<BIND_AT_ENV002_MERGE>` / open question below.

### 4.6 `packages/node-agent/src/index.ts`

Anchor: closing of the existing `./oci-gated-runtime.ts` export block. Append:

```ts
export {
  EnvironmentCommandRunner,
  EnvironmentOwnerRegistry,
  deriveEnvironmentWorkspaceRoot,
  type EnvironmentCommandRunnerOptions,
} from "./environment-runner.ts";
```

Names are final only after bind check; zero deleted lines.

### 4.7 `packages/node-agent/src/runner.ts`

Default: no write. If bound transport composition requires a registration-only seam, allowed anchor is `export interface JobExecutor {` or `export interface JobRunnerOptions {`; add only an independent port field/type, never branch into `executeOne`, change terminal mapping, scratch cleanup, allocation behavior, timeout, or NET001 teardown. Any broader change => stop.

## 5. Workspace Root / execution shape

Provisional root algorithm:

```text
root = resolve(config.work_dir, "environments", encode(env_id), `g-${generation}`, encode(owner_id), "workspace")
```

`encode` must be a deterministic safe single path segment from validated IDs; after `resolve`, verify `relative(environmentsRoot, root)` is non-empty, non-absolute and does not start with `..`. Caller cannot provide the path. Do not put the root under `jobs/` and never pass it to Job finally cleanup.

For execute: acquire owner-local mutex/dedupe; validate full envelope/current incarnation before any local mutation; prepare NET001 with Environment owner; bind root to `/workspace`; sanitize credential-shaped env keys; normalize relative workdir before filesystem mutation; launch with bounded timeout/AbortSignal; stream into bounded private refs; teardown; verify owned process/container/descendant absence; send fenced terminal; only after authoritative terminal admission may idle be reported. No allocator release.

## 6. Open questions for Controller binding

1. What is the final ENV002 exported service/store type and exact transaction that K1 should call for current authority + fenced terminal/ambiguous admission?
2. Which component is the typed CP caller of `EnvironmentAgentRegistry` before API002/WIR001: ENV002 service directly, a small internal coordinator, or gateway-only methods? Choose one; do not wire future public API.
3. What is the inbound/outbound Environment command transport shape on the existing agent HTTP/heartbeat protocol without altering legacy Job wire behavior? If new endpoints/messages are needed, bind exact paths/types and write ownership.
4. How is fixed-pool allocation fencing represented in the ENV003 wire envelope where there is no lease `epoch`? Reuse frozen `AllocationRef`; do not invent an epoch.
5. Which CHK001 validated source-snapshot descriptor/path is authorized for initial root seeding after ENV002 create? Bind exact type/validator; no raw archive/path guessing.
6. Can `main.ts` compose the Environment OCI adapter with additive lines, or should the Controller authorize/split a small local extraction of the existing OCI factory to avoid duplicated configuration?
7. Is a control-plane/node-agent public `index.ts` export actually needed for production composition/tests? If not, omit the corresponding local write.
