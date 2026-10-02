# NET001 implementation map

> **BOUND — authoritative state (Controller reconciliation, 2026-10-02).** This pack is bound to `version/v0.4.0@2e2720caeb6832b0292382dbb2b94709490afd0c` (pack commit `d23ae3e9b15432daf589eb778290371ea2fc8668`; dependency completion RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4, ENV001@2e2720caeb6832b0292382dbb2b94709490afd0c) and is `PACK_CURRENT` for its builder dispatch. Any wording below that calls this pack a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded by this banner. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

Preparation base: `3a1250e65aa8ef8ee1150c105306ffece7517c0e` / tree `373329be74439ea23277bdf613cc51c27a4d5d3b`. This is a repository map for Controller binding, not implementation authorization.

## Actual base surfaces

| Path | Actual symbols / behavior at preparation base | NET001 use |
|---|---|---|
| `packages/contracts/src/runtime-revision.ts` | `RUNTIME_REVISION_CONTRACT_VERSION`, `RuntimeConsumerKindSchema`, `RuntimeConsumerReferenceSchema`, `projectRuntimeRevision`, `projectRuntimeRevisionDescription`, `ManifestDigestSchema` | **read-only** RT001 consumer-neutral immutable runtime projection. Current blob `1712b6b520a996dd1acb130c2342783237bae064`. |
| `packages/node-agent/src/runner.ts` | `JobExecutor`, `JobRunnerOptions`, `sanitizeJobEnv`, `JobRunner`; gated path currently calls `gate.prepare`, rejects non-`ProcessRuntime`, then prefixes command with `gate.processPrefix` | additive A1 branch for revision-backed Job; preserve admission ledger/fences/log/artifact/status/network ownership. Current blob `382b67ccfbe27b735e9e57e21b77b1807f09961b`. |
| `packages/node-agent/src/runtime.ts` | `ContainerRuntime`, `ProcessRuntime`, `CliContainerRuntime`, `DockerRuntime`, `ContainerdRuntime`; CLI runtime can materialize digest but defaults bridge and broad label cleanup | **read-only material input**; do not weaken/redefine legacy runtime. Current blob `618aee25a5f391d90e6e562fed9da363e2699678`. |
| `packages/node-agent/src/gate.ts` | `GatePreparation`, `JobGateBoundary`, `GateRuntimeLike`, `ProductionGateBoundary`; maps Job assignment to `{jobId,leaseId,epoch}` | legacy Job boundary compatibility; only minimal additive adapter changes if needed. Current blob `d92f69512f089ad145b9f83e76f4c7b5a1551f38`. |
| `packages/node-agent/src/main.ts` | `createRuntimeFor`, `main`; production path always constructs `GateRuntime` -> `ProductionGateBoundary` -> `ProvisionedGateBoundary` -> `JobRunner` | S3 composition point only after Controller confirms slot. Current blob `e4f0637c93923c9a70be1db373dbafece429862f`. |
| `packages/network/src/job-gate.ts` | `JobGateIdentitySchema`, `JobGateTopologySchema`, `EnforcerIdentitySchema`, `NetworkEnforcementBindingSchema`, `compileJobGate`, `verifyLiveRuleset`, `evaluateAdmission`, budget helpers | retain compiler/readback semantics; compatibility adapter or additive consumer-neutral target identity only. Current blob `4dcf9f30f15bfe4478162e752a6bfba995683dfc`. |
| `packages/network/src/gate-runtime.ts` | `GateExecutor`, `HostCommandExecutor`, `GateIntent`, `AdmittedGate`, `GateRuntime`; `prepare` currently creates/deletes its own netns/veth, installs nft, verifies and admits | key additive namespace-target seam: same compiler/readback/proxy/budget/watchdog behavior on a pre-existing holder namespace. Current blob `686930a0d03e26447a5c244d13e9dd7d72c8b7f9`. |
| `packages/network/src/gate-watchdog.ts` | `startWatchdogLoop`, `watchdogCutJob`, `watchdogJobsFromBindings`, `watchdogSweep` | ensure holder-target binding remains independently cuttable and exact-owner discoverable. |
| `packages/network/src/index.ts` | exports job-gate, gate-runtime and gate-watchdog public package surfaces | additive export only for the internal namespace-target seam if required; no legacy export removal/change. Current blob `efcf439a231a135badad79532a16f88206c54bfa`. |

## New bounded modules proposed by the draft

Names below are implementation-map labels, not frozen public API. F1 allows internal naming changes if the semantic kernels and write set remain fixed.

### `packages/network/src/namespace-target.ts`

Suggested internal responsibilities:
- structural `NetworkNamespaceTarget` carrying holder container ID, namespace handle/name, observed inode and typed owner identity;
- host-executor helpers to re-observe inode/current holder identity before admission and teardown;
- no policy semantics, no alternative compiler, no lifecycle authority.

`GateRuntime` should gain an additive holder-target preparation path (name is implementation choice) rather than silently changing existing `prepare` semantics. It reuses `compileJobGate`/readback/budget/watchdog internals but skips creation of a separate job netns when a verified holder target is supplied. The existing Job path must still produce identical outputs for identical input.

### `packages/node-agent/src/oci-gated-runtime.ts`

Suggested cohesive adapter responsibilities:
- exact RT001 projection materialization and positive digest verification;
- exact-owned inert holder creation and namespace-inode observation;
- invoke holder-target gate installation/readback/admission;
- safe OCI launch options joined to exact holder namespace and exact `/workspace` bind;
- bounded stdout/stderr/exit collection hooks;
- exact-owned workload/descendant teardown followed by gate + holder teardown and absence checks;
- crash-discovery labels/identity that are exact-owner scoped, not broad cleanup authority.

It must not own Job status/log/artifact/idempotency/retry or Environment lifecycle.

## A1 JobRunner integration

The existing runner's gate-only-ProcessRuntime refusal is the exact preparation-base gap. Add a narrow discriminator supplied by bound RT001/ENV001/WIR001-facing data:

```text
legacy prebuilt Job ------------------> existing runtime + existing gate behavior
revision-backed Job + gated capability -> NET001 gated OCI adapter
revision-backed Job without capability -> typed refusal before Running, zero launch
```

Do not infer revision-backed status from image-string shape. Consume the durable typed contract available at the bound base. Until ENV001 merges, its exact capability/envelope names are `BIND_TIME_REQUIRED` and must not be guessed in code or this draft.

## Complete N001 attachment to holder namespace

The L3 must explicitly trace one holder target through:

1. policy compilation: existing `compileJobGate` / NetworkSpec validation;
2. install: nft ruleset installed inside the holder network namespace target;
3. readback: existing exact `verifyLiveRuleset` semantics, fresh at admission;
4. proxy/resolver readiness: existing GateRuntime readiness checks;
5. byte/cost budget: existing counter parsing + action semantics;
6. heartbeat: shared monotonic heartbeat source;
7. watchdog: existing independent watchdog can identify/cut the holder-target gate;
8. launch fence: holder inode + owner + exact readback checked after install, before process creation;
9. teardown: exact-owned workload/descendants -> verified gate removal -> holder removal -> verified absence.

A code path that merely sets Docker `--network container:<holder>` without steps 1–8 is not NET001 completion.

## Tests to add/extend

- New `oci-gated-runtime*.test.ts`: P1/N1/N3/N12/N13/N14 and adapter lifecycle fakes.
- New network `namespace-target*.test.ts` plus focused `gate-runtime*.test.ts`: target inode/owner checks, legacy prepare compatibility, tamper/refusal behavior.
- Extend `runner-gate.test.ts` for A1 branch without replacing current legacy gate tests.
- Re-run `assignment-delivery-dedupe.test.ts`, `assignment-redelivery.regression.test.ts`, `runner.test.ts`, logs/artifact/network tests for F5/K8.
- Real tuple tests may live under the two owning package test directories but must be opt-in and fail/skip truthfully outside the authorized Linux tuple.

## Binding TODOs

1. Record ENV001 merge SHA/tree and exact exported symbols/paths.
2. Record live S3 slot holder/serialization decision from #110.
3. Re-read every actual path/blob above on the bound base; update this map if material drift occurred.
4. Resolve whether the holder-target seam can be fully additive to `GateRuntime.prepare`; if not, map exact compatibility guards and N2/F5 regression tests before Builder dispatch.
5. Confirm no new npm dependency/root manifest change is needed.
