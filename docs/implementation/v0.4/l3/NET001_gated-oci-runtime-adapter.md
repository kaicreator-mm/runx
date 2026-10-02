# NET001 — Gated OCI Runtime Adapter (L3)

- Authority: Frozen PRD v0.4 §§4.3, 6 (journeys 2/14), 10, 11; Frozen L2 §2 (runner/runtime/job-gate/gate-runtime/gate-watchdog rows), §3, §5 step 6, §6, §10 U3/U10, §11; Task Pack **W1-R2 §NET001** = W1-R1 §NET001 (`b418ca97`) + Amendment A1 §A (`126630d0`); Execution Pack `v0.4-NET001-2e2720ca-E1` (base `2e2720caeb6832b0292382dbb2b94709490afd0c`).
- Risk/review: RISK=high, REVIEW=required (network security), FREEDOM=F1. Real tuple: WSL Ubuntu, Docker 29.1.3, nft 1.1.6, privileged netns/nft via Controller-authorized `wsl -u root` (#110).
- Modules: `packages/network/src/namespace-target.ts` (new additive seam), `packages/network/src/gate-runtime.ts` + `gate-watchdog.ts` + `index.ts` (additive holder-target path/exports), `packages/node-agent/src/oci-gated-runtime.ts` (new adapter), `packages/node-agent/src/runner.ts` + `main.ts` + `index.ts` (additive A1 lane + S3 composition). Read-only consumed contracts: RT001 `packages/contracts/src/runtime-revision.ts` (`0.4.0-rt001-r1`), ENV001 `packages/contracts/src/environment.ts` (`0.4.0-env001-r1`), legacy `runtime.ts`/`network.ts`/`agent.ts` contracts, `packages/node-agent/src/runtime.ts` (legacy runtimes, material input only).

## 1. Required end state (mapped to code)

One bounded, consumer-neutral gated OCI execution mechanism:

```
RT001 projection (repository@manifest_digest)
  -> OciGatedRuntime.materialize()     exact digest pull + POSITIVE RepoDigests verification
  -> OciGatedRuntime.createHolder()    trusted inert holder container, --network none, exact owner labels
  -> GateRuntime.prepareNamespaceTarget()  complete N001 gate installed INTO the holder netns
  -> OciGatedRuntime.verifyHolderOwnership() owner match (daemon-read labels)   ┐
  -> gate admission: fresh exact readback + inode equality (target verify)     ├ NET001-K1, before any workload process
  -> OciGatedRuntime.launch()            workload container, --network container:<holderID> exactly
  -> collect                             streamed stdout/stderr + exact exit, bounded tail
  -> OciGatedRuntime.teardown()          workload rm -f (exact ID) -> verified gate teardown -> holder rm -f -> absence verified
```

No bridge/host/none-without-gate/ProcessRuntime path exists for the lane (NET001-K2/K7). The same adapter serves Environment execution identities (consumer-neutral owner type; wiring is ENV003) and the A1 revision-backed Generic Job lane (this task, through `JobRunner`).

## 2. Interface inventory

### 2.1 `packages/network/src/namespace-target.ts` (new)

| Export | Shape | Authority / notes |
|---|---|---|
| `GatedWorkloadOwnerSchema` / `GatedWorkloadOwner` | discriminated union: `{ kind: "job", jobId, leaseId, epoch }` \| `{ kind: "environment", envId, ownerId, generation }` | consumer-neutral typed workload identity; mirrors ENV001 `AllocationConsumerSchema` job/environment identity fields without importing them (contracts stay S0 read-only) |
| `NetworkNamespaceTargetSchema` / `NetworkNamespaceTarget` | `{ holderContainerId, namespacePid, namespaceInode, owner }` | pre-existing trusted holder namespace facts: exact container id, host pid handle, observed netns inode, typed owner. Facts to VERIFY, never to trust blindly |
| `targetEnterArgv(target, ...cmd)` | `["nsenter","-t",<pid>,"-n",...cmd]` | host-executor argv to run inside the target namespace (nsenter enters only the netns; host fs/binaries stay visible — same probe commands as the legacy path) |
| `parseNetnsInode(readlinkOut)` | `"net:[4026533087]"` → `4026533087` \| null | /proc/<pid>/ns/net symlink parser |
| `observeNamespaceInode(executor, pid, timeoutMs?)` | `Promise<number \| null>` | fresh inode observation through the GateExecutor seam |
| `verifyNamespaceTargetCurrent(executor, target)` | `Promise<{ ok: true } \| { ok: false; reason: "holder-missing" \| "holder-inode-changed"; detail }>` | re-observes and compares — the K1/N12 inode check |

No policy semantics, no alternative compiler, no lifecycle authority.

### 2.2 `packages/network/src/gate-runtime.ts` (additive)

| Export/change | Shape | Notes |
|---|---|---|
| `GateRuntime.prepareNamespaceTarget(input, hardCostCapability?)` | `input: { identity: JobGateIdentity; spec: NetworkSpec; intent: GateIntent \| null; target: NetworkNamespaceTarget }` → `Promise<AdmittedGate \| GateRefusal>` | additive holder-target preparation: SAME compile (`validateNetworkSpec`/`compileEgressPolicy`/`installPrecondition`/`compileJobGate`), SAME exact readback (`verifyLiveRuleset`), SAME admission (`evaluateAdmission` with fresh live evidence), SAME budget/watchdog semantics. Skips creation of the gate-owned netns (the holder owns it); veth pair/addressing/route are materialized exactly as legacy, the job end moved by **pid** |
| `AdmittedGate.processPrefix` on the target path | `["nsenter","-t",<pid>,"-n"]` | truthful in-ns prefix (the adapter uses Docker join instead; the prefix is honest for any process consumer) |
| internal `entry` discriminator | `{ kind: "owned-netns" }` (legacy `prepare`) \| `{ kind: "holder-target", target }` | legacy `prepare()` argv sequences and behavior are byte-identical (existing read-only suites pin them); only new code paths consult the discriminator |
| `GateRefusalReason` (unchanged) + target facts in `GateRefusal.detail` | — | refusal semantics unchanged; `REFUSED_VERIFY_FAILED` covers inode mismatch (mapped as the readiness check `namespace-target-current`) |

Target-path install order (F3 order preserved): leftover host veth + leftover `inet ecf_job` table in the target flushed best-effort → **ruleset into the dark target first** (holder is `--network none`, loopback only) → veth pair created → job end moved by pid → job address/loopback/link/default route inside the target → heartbeat → ordered readiness (`namespace-target-current` (inode re-observed == recorded), `veth-materialized`, `default-route`, `ruleset-installed` exact readback, `revision-current`, `enforcer-current`, `proxy-reachable`, `resolver-reachable`) → admission with fresh live evidence.

Target teardown/fail-close: verified host-veth absence (same delete loop) and `nft delete table inet ecf_job` inside the target with verified readback absence (the legacy path destroys the whole netns instead); unverifiable deletion falls back to the verified kill-switch in BOTH chains, then heartbeat withdrawal — identical fail-close ladder.

### 2.3 `packages/network/src/gate-watchdog.ts` (additive)

| Change | Shape | Notes |
|---|---|---|
| `WatchdogJobRef.netnsPid?: number` | optional | when present, `watchdogCutJob` enters the namespace via `nsenter -t <pid> -n` for kill-switch install/readback (the verified host-veth delete loop is namespace-agnostic and unchanged). Absent ⇒ legacy argv, byte-identical |
| `watchdogJobRefForTarget(binding, target)` | `WatchdogJobRef` | additive mapper for holder-target gates; `watchdogJobsFromBindings` unchanged |

The watchdog stays independent: it reads the shared monotonic heartbeat (`heartbeatPath` seam) and cuts through the executor without the agent. Crash discoverability is exact-owner scoped (adapter labels, §2.5) — never a broad scan.

### 2.4 `packages/node-agent/src/oci-gated-runtime.ts` (new adapter)

| Export | Shape | Notes |
|---|---|---|
| `RevisionBackedJobResolution` | `{ consumer: { consumer_kind: "job"; job_id; lease_id; epoch }; revision: { revision_id; repository; manifest_digest }; platform?: string }` | typed A1 lane fact: ENV001 `AllocationConsumer` job-variant identity + RT001 projection identity (`repository` + `ManifestDigest`). Never inferred from image-string shape |
| `RevisionBackedJobLane` | `{ resolve(assignment: JobAssignment): RevisionBackedJobResolution \| null }` | the WIR001-facing discriminator port. null ⇒ legacy path, byte-identical |
| `GatedOciSupportVerdict` | `{ supported: true } \| { supported: false; reason }` | capability check result (K7) |
| `OciGatedRuntime` | see below | the adapter; docker/GateRuntime driven through injected seams only |
| `OciGatedRuntimeOptions` | `{ executor: GateExecutor; spawnFn?: SpawnFn; holderImage: string; holderCommand?: string[]; gateRuntimeFactory: () => HolderTargetGateRuntime; warn?; killGraceMs?; labelPrefix? }` | `holderImage` is the node-configured trusted inert image (digest-pinned ref); absence of the option in composition ⇒ capability absent |
| `HOLDER_TARGET_GATE` types | `OciGatedPrepareRequest`, `OciGatedPrepared`, `OciGatedTeardownResult`, `OciGatedRunResult` | staged port so `JobRunner` keeps lifecycle ownership |

`OciGatedRuntime` methods (pack contract §3.2 ports):

| Method | Behavior | Fail-closed |
|---|---|---|
| `capabilityDescriptor()` | ENV001-shaped `EnvironmentCapabilityDescriptor` (protocol `runx-environment`, v1, tuples `[{ platform: linux/<host arch>, network_enforcer: "n001-netns-nft" }]`) | the bounded WIR001 seam; no scheduling/routing implemented here |
| `supports(resolution)` | holder image configured ∧ platform compatible (when declared) | `{ supported: false, reason }` otherwise (K7) |
| `materialize(projection)` | `docker image inspect repository@digest`; miss ⇒ `docker pull repository@digest`; post-condition: inspect succeeds ∧ `.RepoDigests` contains exactly `repository@digest`; records `.Id` (config id) for the P3 binding chain | pull/inspect/RepoDigests mismatch ⇒ `EcfError("internal")`, zero further steps |
| `createHolder(owner)` | `docker rm -f <exact leftover>` ⇒ `docker run -d --network none --dns <resolver>... --label <exact owner labels> <holderImage> <holderCommand>`; inspect ⇒ pid + running; observe `/proc/<pid>/ns/net` inode; returns `NetworkNamespaceTarget` + holder record | any failure ⇒ exact-id cleanup + typed refusal (`holder-unavailable`) |
| `prepare(req)` | hard-cost preflight FIRST (`validateNetworkSpec`+`compileEgressPolicy`+`installPrecondition`, before the holder exists — N11) ⇒ materialize ⇒ createHolder ⇒ `GateRuntime.prepareNamespaceTarget(...)` ⇒ `verifyHolderOwnership()` (daemon labels == owner) | refusal ⇒ holder removed verified; typed error; zero workload process |
| `launch(prepared, policy)` | `verifyNamespaceTargetCurrent` (inode re-check, N12) ⇒ spawn `docker run` argv (§2.5) attached; timeout ⇒ `docker kill TERM`→grace→`KILL` (exact name); abort ⇒ same ladder; exit = CLI-propagated container exit, cross-read via inspect; bounded per-stream tail kept for diagnostics | spawn failure ⇒ `docker rm -f` exact + throw |
| `teardown(prepared, reason)` | workload `docker rm -f` + verified `docker inspect` absence ⇒ `gate.teardown` (verified) ⇒ holder `docker rm -f` + verified absence. Idempotent; returns `{ workloadAbsent, gate: TeardownResult, holderAbsent, verified }` | never reports completion on an unverified absence; broad label scans are never the proof (F2) |

### 2.5 Launch argv construction (NET001-P1/N1)

`buildWorkloadArgv(...)` produces, in order:

```
docker run --name <exact ecfn1w-...>
  --network container:<holderContainerId>          # K2: exactly the recorded holder — the ONLY network mode
  --label ecf.net001.managed=true --label ecf.net001.role=workload
  --label ecf.net001.owner-kind=job|environment (+ exact owner id labels)
  --cap-drop ALL --security-opt no-new-privileges
  -v <ownerWorkspaceRoot>:/workspace               # the ONLY host mount (owner-local workspace root)
  -w /workspace[/<safe-relative-workdir>]          # default /workspace; ../ escapes refuse construction
  -e KEY=VALUE ...                                 # scrubbed env only (runner's sanitizeJobEnv output)
  <repository>@<manifestDigest> <argv...>          # argv array, no shell interpolation
```

Unrepresentable by construction (N1): `--privileged`, `--cap-add`/NET_ADMIN, host/bridge/none network modes, container-runtime socket or any non-workspace host mount. The builder has no parameter that can express them; hostile `workdir`/`env` inputs are rejected or scrubbed before argv construction. Holder argv: `docker run -d --name <exact> --network none [--dns R]... <exact owner labels> <holderImage> <holderCommand>` (default inert `sleep 1000000`; workloads inherit the holder's `/etc/resolv.conf` from Docker's container-netmode propagation — verified on the real tuple).

### 2.6 `packages/node-agent/src/runner.ts` (additive A1 branch)

`JobRunnerOptions` gains `revisionLane?: RevisionBackedJobLane \| null` and `ociGated?: OciGatedRuntime \| null`. In `executeOne`, immediately after the `Preparing` status and BEFORE the legacy N002 gate boundary:

```ts
const revisionJob = this.revisionLane?.resolve(a) ?? null;
if (revisionJob !== null) {
  await this.executeRevisionBacked(a, revisionJob, scratch);   // A1 lane; never touches this.runtime/this.gate
  return;
}
// … legacy path byte-identical …
```

`executeRevisionBacked` mirrors the legacy lifecycle with the adapter as the process core:

1. capability: `ociGated == null` or `supports()` false ⇒ typed refusal `REFUSED_GATED_OCI_CAPABILITY_*` thrown **before `Running`** — zero adapter launches, zero legacy runtime calls (K7/N13/N14);
2. scratch + storage source fetch (same helpers as legacy);
3. `prepared = ociGated.prepare(...)` — materialize→holder→gate install→K1 (§2.4), all before any workload process; a refusal throws typed error (gate/holder cleaned by the adapter);
4. `Running` status (with `runtime_cache_hit`), LogStreamer + accountant + **the runner's existing gate monitor loop** over `prepared.gate` (budget terminate / failed-closed ⇒ abort — unchanged semantics);
5. `ociGated.launch(...)` — workload process creation happens only here; streamed output → LogStreamer; timeout/abort via the runner's `AbortController` + `resolveTimeout` (unchanged);
6. verified `ociGated.teardown("job finished")` BEFORE `Collecting`; unverified ⇒ `Failed` (never `Completed` with an unverified gate — identical rule to legacy);
7. `Collecting` → log flush → artifact collection from the host scratch (the container's `/workspace` bind) → terminal status mapping identical to legacy (`aborted`→Interrupted, `timedOut`→Failed, exit 0→Completed, else Failed);
8. `finally`: best-effort idempotent `teardown` safety net + honest warning on unverified, scratch `rm` — identical ladder to legacy. The legacy `runtime.cleanup()` and legacy gate are never invoked on this lane.

Job lifecycle authority stays with `JobRunner`: delivery admission ledger/dedupe (`execute()`), stale-epoch/attempt fences, retry/side-effect authority (CP-side, untouched), status/log/artifact handling, NetworkSpec budget monitor ownership, timeout/abort, storage credentials never reach the lane (the runner never reads `storage_credentials`; `sanitizeJobEnv` strips credential-shaped keys before argv construction — K5/N3).

### 2.7 S3 composition (`main.ts`, `index.ts`)

`main.ts` (S3 holder, confirmed at dispatch): when `ECF_GATED_OCI_HOLDER_IMAGE` is set (digest-pinned trusted holder image), constructs `OciGatedRuntime` over `HostCommandExecutor` with a fresh `GateRuntime` per execution (same `heartbeatPath` + DNS probe composition as the legacy boundary) and injects it as `ociGated` into `JobRunner`. Unset ⇒ `ociGated: null` ⇒ every revision-backed Job is refused typed before `Running` (fail-closed, K7) and legacy behavior is untouched. **No `revisionLane` resolver is wired at this base**: no durable typed CP channel for revision-backed Jobs exists before WIR001 (W2-R2 §B owns capability-selected routing); wiring a guess from wire shape is forbidden by the pack. The lane is exercised for real through the port (real-tuple P3). `index.ts` addsitively exports the adapter + lane types (network `index.ts` exports the seam).

## 3. Semantic kernel mapping

| Kernel | Predicate | Code path | Proven by |
|---|---|---|---|
| NET001-K1 | launch ⇒ exact readback ∧ inode equality ∧ owner match, after install, before process creation | `GateRuntime.prepareNamespaceTarget` admission (fresh `verifyLiveRuleset`) + `namespace-target-current` readiness (inode re-observed == recorded) + `OciGatedRuntime.verifyHolderOwnership` (daemon labels == owner) all precede `launch()`; `launch` re-verifies the inode | P2/P3 real; N9/N12 real+unit |
| NET001-K2 | workload network mode is exactly the recorded holder | `buildWorkloadArgv` emits only `--network container:<holderContainerId>`; no other mode is representable | P1 unit; P2/P3 real; N1 unit; N14 unit |
| NET001-K3 | teardown ⇒ no owned container/process ∧ gate removed ∧ holder removed, verified | `OciGatedRuntime.teardown` exact-id `rm -f` + `inspect`-absence + `gate.teardown` verified (veth absent ∧ `ecf_job` table absent) + holder verified absence | F1/F2/F4 real; teardown unit |
| NET001-K4 | legacy Job gate identity/hash/policy unchanged for identical inputs | compile inputs/outputs untouched: holder path uses the same `compileJobGate`; test asserts identical `policyRevision`/`ruleset`/`readbackRules` for identical inputs across both paths; legacy `prepare()` byte-untouched | N2 unit + read-only legacy suites (job-gate/gate-runtime/runner-gate) |
| NET001-K5 | workload env/mounts carry no CP/agent token, registry credential, runtime socket | builder accepts only pre-scrubbed env; no credential parameter exists; single workspace mount; `--cap-drop ALL`; runner never reads `storage_credentials` | N1/N3 unit; P2 real (argv/env inspection) |
| NET001-K6 | revision-backed Job launch executes the RT001 projection digest ∧ K1 before process creation | launch image ref is verbatim `repository@manifest_digest` (never a tag); materialize positively binds local image to the digest (RepoDigests); workload `.Image` == image `.Id` recorded at materialize; K1 precedes `docker run` | P3 real (independent digest facts recorded) |
| NET001-K7 | absent/incompatible capability or missing holder ⇒ typed refusal before RUNNING, never ProcessRuntime/ungated | runner branch checks `ociGated`/`supports()` before `Running`; holder failure inside `prepare` throws before `Running`; no fallback code path exists | N13 unit; N12 real |
| NET001-K8 | legacy prebuilt Job lifecycle outcomes regression-identical | `executeOne` legacy path byte-identical; branch fires only on `revisionLane.resolve() ≠ null`, which no production composition wires at this base | F5/N2: read-only legacy suites (runner/runner-gate/assignment-*) re-run unchanged on the candidate |

## 4. Oracle → evidence map

| Oracle | Kind | Where |
|---|---|---|
| NET001-P1 launch argv/options builder | unit | `packages/node-agent/test/oci-gated-runtime.test.ts` |
| NET001-P2 install+readback+inode then launch | real tuple | `packages/node-agent/test/oci-gated-runtime.real-tuple.test.ts` (opt-in, WSL root) |
| NET001-P3 revision-backed Job end-to-end, digest equality | real tuple | same file (full `JobRunner` A1 lane, fake CP transport, real docker/nft/netns) |
| NET001-N1 privilege/host/socket/mounts unrepresentable | unit | `oci-gated-runtime.test.ts` |
| NET001-N2 legacy identity/hash regression | regression | `namespace-target.test.ts` (compile identity both paths) + read-only `job-gate.test.ts`/`gate-runtime.test.ts`/`runner-gate.test.ts` re-run |
| NET001-N3 env scrubbing | unit | `oci-gated-runtime.test.ts` |
| NET001-N4 metadata deny | real tuple | counters `metadataDropPackets > 0` + connect failure |
| NET001-N5 direct-IP deny | real tuple | direct external IP connect fails inside the gate |
| NET001-N6 DNS controls | real tuple | approved resolver answers (readiness + `nslookup`); unauthorized resolver fails |
| NET001-N7 class/proxy enforcement | real tuple | proxy endpoint reachable/served; non-proxy external fails |
| NET001-N8 byte budget action | real tuple | `max_external_bytes` exceeded ⇒ budget terminate ⇒ job Interrupted, gate verified dark |
| NET001-N9 ruleset tamper detected | real tuple (+unit) | tampered live ruleset fails fresh readback ⇒ refusal/cut, verified dark |
| NET001-N10 watchdog heartbeat loss acts | real tuple (+unit) | independent sweep cuts holder-target gate verified (deleted/blocked) |
| NET001-N11 unsupported hard-cost refuses before launch | real tuple (+unit) | refusal before holder/veth/workload; verified-clean resources |
| NET001-N12 missing/mismatched holder refuses | real tuple (+unit) | dead holder, changed inode, owner mismatch each refuse before workload creation |
| NET001-N13 missing capability ⇒ refusal before RUNNING, zero processes | unit_integration | `oci-gated-runtime-runner.test.ts` (statuses + spies) |
| NET001-N14 fallback path absent | unit_integration | `oci-gated-runtime-runner.test.ts` (legacy runtime + gate spies zero on the lane) |
| NET001-F1 background grandchild reaped | real tuple | marker `sleep` descendant absent after teardown (`docker rm -f` cgroup reap) |
| NET001-F2 teardown leaves nothing owned | real tuple | workload/gate/holder verified absent by exact identity |
| NET001-F3 crash discoverability by exact owned identity | real tuple | `kill -9` the driver mid-run; exact-owner label filter finds holder+workload for recovery cleanup |
| NET001-F4 revision-backed Job teardown reaps descendants + holder/gate | real tuple | abort through the full runner lane; verified absence |
| NET001-F5 legacy suites unchanged | regression | read-only `runner.test.ts`, `runner-gate.test.ts`, `assignment-delivery-dedupe.test.ts`, `assignment-redelivery.regression.test.ts`, network suites re-run on the candidate |

Real-tuple tests are opt-in (`ECF_NET001_REAL_TUPLE=1` + Linux root + docker + nft); outside the authorized tuple they report NOT_RUN truthfully (skip), never PASS.

## 5. Owner attribution / boundaries

- `JobRunner` remains the sole owner of: assignment dedupe/fencing, retry/side-effect authority, statuses, logs, artifacts, budget monitor loop, timeout/abort, scratch lifecycle.
- `OciGatedRuntime` owns: image materialization identity, holder/gate/workload exact-id lifecycle, launch argv construction, bounded collection, verified teardown. It never touches Job status/log/artifact/idempotency or Environment lifecycle.
- `GateRuntime.prepareNamespaceTarget` owns: complete N001 enforcement on the holder target (compiler/readback/proxy-resolver readiness/budget/watchdog-compatible fail-close), additively; legacy `prepare()` is byte-untouched.
- WIR001 (W2-R2 §B) will own: CP-side capability-selected routing of revision-backed Jobs (the production `revisionLane` resolver). ENV003 will own: Environment owner runner wiring to the same adapter. RT003 owns revision lookup. NET001 implements none of them.
- Forbidden honored: no bridge/host/ungated/ProcessRuntime fallback, no legacy Job behavior change, no Store/API/scheduler/Environment lifecycle, no new package/dependency/root manifest edit, no contract edits (S0 closed).

## 6. Non-claims

- No cloud/Aliyun tuple is claimed (not run); the real tuple is exactly WSL Ubuntu + Docker 29.1.3 + nft 1.1.6 recorded in evidence.
- No automatic crash recovery or side-effect replay (F3 proves discoverability for recovery cleanup only).
- No Environment lifecycle, WIR001 routing, Store/API/scheduler behavior.
- Unit/fake evidence is never presented as real netns/nft/Docker enforcement; the historical #107 H4 primitive is not used as a substitute.
- The holder shares the workload's trust boundary only for the network namespace: the holder runs a node-configured trusted inert image with no workload command authority; the workload never receives the holder's or the agent's credentials.
