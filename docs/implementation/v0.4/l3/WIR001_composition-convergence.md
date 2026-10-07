# WIR001 L3 — Production Composition Convergence (#128)

Task: WIR001 (sole S5 holder) · Pack: `v0.4-WIR001-eab6c294-E1` (BOUND, Q1–Q8 adjudicated #110 comment 5991770935) · Branch: `task/v0.4-WIR001-composition-convergence` · Base: `69a40e31f3fbc22088391d803dc2fd3ca3222d08` (eab6c294 + bound pack).

## 1. Interface inventory (what WIR001 added/composed)

### Control plane
| Surface | Kind | Notes |
|---|---|---|
| `packages/control-plane/src/store/migrations.ts` (NEW) | migration registry | Q1-A: `STORE_MIGRATIONS` (ordered, owner-attributed, additive-only), `STORE_SCHEMA_VERSION_HEAD`, `assertStoreMigrationRegistry()` exactly-once/monotonic self-check. Entry 1 = the v0.3→v0.4 additive delta (the previous monolithic gate semantics preserved byte-for-byte: one transaction → SCHEMA_SQL → user_version=1). |
| `store/sqlite.ts` `prepareCompatibleSchema` | registry driver | Refuses `user_version > head` (`IncompatibleStoreSchemaError`, unchanged semantics — old binary refuses newer schema); applies pending entries in one `BEGIN IMMEDIATE`; never lowers user_version; ROLLBACK preserves the original on failure. `ENV002_SCHEMA_VERSION` = registry head (compat alias). Constructor ordering (foreign_keys → single-active lock → gate → idempotent SCHEMA_SQL) unchanged. |
| `src/composition.ts` (NEW) | composition helper | `composeEnvironmentDomainBase` (RT003 + ALLOC001 + ENV002 + gateway `runtimeRegistry` lookup + capability status) and `composeEnvironmentDomainServices` (CHK002 + RES001 + RES002 + API002 gateway). Strict deps admission (owner precedent). |
| `src/config.ts` | additive groups (Q3) | `build: BuildBackendConfigSchema.nullish()` (wraps the RT002 `BuildAdapterConfigSchema`), `principalChannel: {secret ≥16, keyId?}`, `environments: {enabled?}` (explicit opt-OUT only). `gate` (existing) is the gate-intent input. Zero deleted lines. |
| `src/server.ts` | additive wiring | `createControlPlane` composes the domain unless `deps.environmentService` (legacy seam) is supplied, `deps.environmentDomain` (injection override) is supplied, or `config.environments.enabled === false`. The ENV003 registry construction block is byte-identical (fed by the effective environment service). `registerApplicationRoutes(api, gateway)` registers `POST /v1/application/invoke` after `environmentAgents.registerRoutes` (server.ts:222 precedent). New additive `ControlPlaneDeps.environmentDomain?` / `ControlPlane.environmentDomain`. Gateway `runtimeRegistry` := `deps.runtimeRegistry ?? domainBase.runtimeRegistry` (legacy lookup semantics preserved, agent-gateway.ts:490 projection shape). |
| `src/index.ts` | additive exports | composition module, migration registry, `GateConfigSchema`, new config schemas, API002 gateway surface, `ENV002_SCHEMA_VERSION`/`IncompatibleStoreSchemaError`. |

### CLI (S5 composition root)
| Surface | Kind | Notes |
|---|---|---|
| `src/config.ts` | additive keys (Q3) | `gate` (raw passthrough record), `build: {adapter}`, `principalChannel: {secret, keyId?}`, `environments: {enabled?}`; env `ECF_APPLICATION_ASSERTION_SECRET` / `ECF_APPLICATION_ASSERTION_KEY_ID` map onto `principalChannel`. |
| `src/compose.ts` | S5 loader | `controlPlaneConfig()` maps the four groups explicitly (absent group ⇒ not set ⇒ CP composes that capability disabled); `buildSystem` surfaces the fail-closed matrix as composition warnings. |
| `src/commands/admin.ts` | env pass-through | `applicationAssertionSecret`/`applicationAssertionKeyId` → `AdminServerConfig` (API002's admin-side fail-closed handles the rest). |

### Node agent (entry composition only)
| Surface | Kind | Notes |
|---|---|---|
| `revisionBackedJobLane()` (main.ts) | NET001 lane resolver | Resolves an assignment as revision-backed IFF the CP attached the RT003 projection (`assignment.runtime != null`); the resolution carries the RT003 identity triple (`name`=revision_id, `image`=repository, `digest`=manifest digest) + exact job consumer identity. Null projection ⇒ legacy prebuilt path byte-identical (K6/F4). Wired unconditionally into `JobRunner` (resolves the deliberate main.ts deferral; without `ECF_GATED_OCI_HOLDER_IMAGE` the lane refuses typed BEFORE Running — NET001-K7). |
| `AgentMainPorts` + `wireEnvironmentRunnerHandlers()` (main.ts) | CHK002/CHK003 registration | `main(env, argv, ports?)` registers `registerCheckpointSaveCaptureHandler({capture: createCheckpointCapture({}), put})` and `registerCheckpointRestoreInstallHandler({restorer: createCheckpointRestorer({storage: <narrowed read port>, resolveRuntimeRevision, limits: DEFAULT_WORKSPACE_MANIFEST_LIMITS, stagingParent})})` exactly once each when the ports are supplied. |

## 2. Capability/config fail-closed inventory (WIR001-K1; every reason is a stable string asserted exactly)

| Capability | Config input | Disabled reason (exact) | Enforcement surface |
|---|---|---|---|
| build | `build` group (+storage +registry credential) | `build_backend_unconfigured` / `storage_unconfigured` / `registry_unconfigured` / `manifest_verifier_unconfigured` | `EnvironmentCapabilityStatus.build` (N1-1/N1-2); RT003 gets a typed disabled backend that fails build operations with the reason verbatim; the RT002 adapter is composed+validated when configured but NOT handed to RT003 while admission is disabled (no staging/buildx/push side effects). |
| registry | `build.adapter.registry.credentials_ref` | `registry_unconfigured` / `manifest_verifier_unconfigured` | `EnvironmentCapabilityStatus.registry` (N1-2). |
| checkpoint backing | `storage.scheme` (mem = non-durable) | `checkpoint_backing_not_durable` | API002 gateway receives `checkpointSave/release/resume: undefined` ⇒ save/release/resume routes fail closed typed `unavailable`; the services stay composed for owner-internal paths (N1-3). |
| gate intent | `gate` | `gate_intent_unconfigured` | Owner registry `requireGate()` refuses Environment dispatch typed when gate is null (no ungated Environment dispatch is structurally possible); composition status carries the reason (N1-4); legacy ungated CP semantics preserved (config absent ⇒ assignments carry no gate). |
| principal channel | `principalChannel.secret` (both processes; admin reads `ECF_APPLICATION_ASSERTION_SECRET`) | `principal_channel_unconfigured` | API002 verifier `undefined` ⇒ every application route typed `unavailable` with zero domain calls (API002-N6); legacy admin/UI and `/v1` routes unchanged (N1-5, asserted through the real gateway handle()). |
| gated-OCI agent | `ECF_GATED_OCI_HOLDER_IMAGE` (node) | `REFUSED_GATED_OCI_CAPABILITY_ABSENT` (owner) | Node lane: a revision-backed assignment on a node without the capability is refused typed BEFORE Running, zero processes (NET001-K7; WIR001-N2b). CP capability-selected routing for Environment commands is the ENV003 owner's poll-time negotiation (registry:271/:286), now live in production via the composed `environmentService`. |
| resume worker (Q6) | live ENV003 registry record | `resume_worker_identity_unresolved` | See §4 gap G3. |

## 3. Kernel → code map + oracle coverage

| Kernel | Code | Oracles |
|---|---|---|
| K1 fail-closed matrix | `composition.ts` status + disabled surfaces; `compose.ts` warnings | N1-1, N1-2(+b), N1-3, N1-4, N1-5(+b), DC-MN-CFG-1 (control-plane/test/composition.test.ts); node rows in node-agent/test/main-wiring.test.ts |
| K2 migration registry | `store/migrations.ts` + `prepareCompatibleSchema` | F1 (constructed v0.3 fixture from blob 069489bb via git cat-file, Q2-A), F2/DC-MN-MIG-2 (newer DB refused, file byte-identical), F5 (mid-transaction interrupt ⇒ ROLLBACK, user_version intact), DC-MN-MIG-1 (exactly-once/monotonic), reopen-at-head no-op (control-plane/test/migrations.test.ts) |
| K3 owner ports only | composition imports only owner modules; no new package dependency edges; root manifests untouched (Q8: zero delta, verified) | P1 gates; diff review |
| K4 negotiation | ENV003 registry composed in production (`environmentService` supplied); legacy gateway has no Environment path | N2 (evidence smoke: legacy agent receives only Job work) |
| K5 revision-backed dispatch | CP `runtimeRegistry` (RT003 projection attached to assignments) + node `revisionBackedJobLane()` | P3 (real tuple), N2b (evidence smoke + lane semantics unit test) |
| K6 legacy unchanged | resolver returns null for projection-less assignments; gateway/Job path untouched | F3/F4 (evidence smoke: prebuilt Job e2e on the assembled build), main-wiring lane test |

## 4. Gaps found and routed (Q4 discipline: compose-only-owner-ready-surfaces; disabled with explicit reason + owner follow-up — never improvised in wiring)

- **G1 — RT003 `RuntimeManifestVerifier` has no production implementation** (repo-verified: test fakes only). Composed as a typed disabled verifier (`manifest_verifier_unconfigured`); build admission and prebuilt manifest verification fail closed through owner semantics. Follow-up owner: RT003/RT002 production verifier task (Controller to dispatch).
- **G2 — node CHK002 put authority**: the owner implementation is `@ecf/storage`'s `CheckpointObjectTransport` ("the @ecf/storage transport satisfies this" — checkpoint-capture.ts:107); `@ecf/node-agent` has no dependency edge to `@ecf/storage` and WIR001's write set forbids package-manifest/lockfile edits (Q8: manifest delta empty). Composition accepts the port via `main(env, argv, ports)` and registers the handler when supplied; production today runs with the capability unregistered (`checkpoint_put_authority_unavailable` — typed refusal at the owner handler). Follow-up: S5/CHK002 grant for the `@ecf/storage` workspace edge + CLI pass-through.
- **G3 — RES002 resume worker identity (Q6)**: the only live incarnation records are `environment_runtime_owners.agent_incarnation_id` (no public Store read) and the ENV003 registry maps (no public accessor). The `resumeWorker` seam is composed fail-closed (`resume_worker_identity_unresolved`, typed `unavailable` preserving the reason through the gateway error vocabulary). Follow-up owner: ENV003/RES002 public incarnation-read surface.
- **G4 — node CHK003 revision lookup**: `createCheckpointRestorer` requires `resolveRuntimeRevision`; no node-facing revision-read surface exists (environment transport exposes only poll/result). Same port-based composition as G2 (`runtime_revision_lookup_unavailable`). Follow-up owner: ENV003/RT003 node revision-read surface.
- **G5 — ENV003 CP-side dispatch handlers (release/resume capture delivery)**: the CP registry's `registerReleaseCheckpointCaptureHandler`/`registerResumePrepareHandler`/`registerCheckpointRestoreInstallHandler`(CP) seams deliver through handlers that must reach the node; the only node channel is the environment poll, which serves prepare/execute intents only. Unregistered handlers ⇒ owner typed `unavailable` refusal (release/resume fail closed; environment stays in its guarded state). Follow-up owner: ENV003 transport decision (poll-intent bridge vs. agent endpoint).
- **G6 — K5 assignment-level capability filtering**: the legacy assignment wire (S0-frozen `agent.ts`) carries no capability field, so the CP cannot refuse a revision-backed assignment to a specific incapable node at assignment time. K5 is enforced as LANE-level fail-closed: the node refuses typed BEFORE Running (zero processes/adapter launches — NET001-K7) and the job fails with the typed reason. Recorded non-claim: assignment-level CP filtering requires an owner contract/scheduler change.

## 5. Q8 declaration (S5 root manifests)

Zero root-manifest delta, as analyzed: all 11 packages registered (pnpm-workspace/tsconfig/vitest), no new external dependency need recorded by any owner pack. `pnpm install --frozen-lockfile` clean at the base; lockfile untouched.

## 6. Non-claims

- The gated-OCI legs of P2/P3 run only on the actual WSL Linux tuple used in the evidence; no cross-machine or cloud claim.
- The RT003 build/prebuilt-verification admission is disabled pending the verifier owner follow-up (G1); any READY revision in evidence runs is seeded out-of-band by the HARNESS through `store.insertPrebuiltReady` (the API002-P4-harness precedent: "a deployment registers its runtime revisions out of band; RT003 owns this authority") — never claimed as production verifier output.
- Multi-instance CP: the API002 nonce store is process-local (single-instance acceptable per the binding); multi-instance durable nonce = explicit non-claim.
- CP-side assignment-level capability filtering for revision-backed Jobs (G6) is a non-claim pending owner surfaces.

## 7. Composition-Completion closure (addendum, #220 — G1–G5 closed)

The five G-gaps in §4 were closed by the Composition-Completion concern (#220, issue body + CONTROLLER_ADJUDICATION #110 comment 6010448139 Q1) as owner-authorized production surfaces; the fail-closed direction of every seam is preserved:

- **G1 CLOSED** — production `RuntimeManifestVerifier` at `packages/control-plane/src/runtime-revisions/registry-manifest-verifier.ts`, composed ONLY of the merged RT002 owner machinery (`verifyPublishedManifest` + `resolveRegistryCredential`; RT003 bound pack EXECUTION_CONTRACT §2 "Registry verifier is injected … WIR001 later wires the real implementation/configuration"). The composition wires it whenever the operator build/registry group is present (anonymous access when `credentials_ref` is null, per RT002-K4); with backend+storage+registry credential the build admission and the composed RT002 adapter are LIVE, and `registerPrebuilt` verifies through the real registry. With NO build group the typed disabled verifier keeps the exact `manifest_verifier_unconfigured` refusal (§3c asserted in `composition-completion.test.ts`).
- **G2 CLOSED** — `@ecf/node-agent` gained the routed `@ecf/storage` workspace edge (lockfile delta: the link only; no new external package). `main()` self-wires the CHK002 put authority (`CheckpointObjectTransport` over the deployment-designated `ECF_CHECKPOINT_STORAGE_DIR`) exactly when that config is present; absent config keeps the exact `checkpoint_put_authority_unavailable` surface.
- **G3 CLOSED** — the ENV003 registry records live agent incarnations (every authenticated poll; a newer incarnation supersedes the prior) and exposes the additive read `latestLiveEnvironmentAgent()`; the composition's `resumeWorker` resolver implements the adjudicated WIR001-Q6 derivation at dispatch time. Unresolved identity keeps the exact `resume_worker_identity_unresolved` typed refusal through the gateway vocabulary.
- **G4 CLOSED** — the CP exposes the agent-authenticated read `GET /v1/agent/runtime-revisions/:revisionId` on the ENV003 registry routes (the same authenticator/transport machinery); the node `main()` composes `resolveRuntimeRevision` from it (typed 404 ⇒ absent). CHK003 remains the visibility/READY/platform authority.
- **G5 CLOSED** — the CP↔node dispatch bridge for the three checkpoint command kinds: `bridgeNodeCheckpointDispatch()` (armed in `createControlPlane`) registers the registry's own dispatch seams over a queued node delivery; nodes poll/submit through `/v1/agent/environment/checkpoint-commands/poll|results` (agent-token authenticated; the existing owner command schemas verbatim — no new wire protocol) via the `NodeCheckpointCommandBridge` loop. Delivery is bounded: an unclaimed command resolves with the typed owner refusal (`IO_FAILURE` / `RESTORE_INSTALL_REFUSED`), never a hang. Residual (recorded): `dispatchResumePrepare` still requires an in-process handler registration — the prepare command is an ENV003 environment command, not a checkpoint kind, and was outside #220's three-kind seam list; resume fail-closes typed (`PREPARE_FAILED`) without it.

The §6 non-claim about out-of-band revision seeding is superseded for verifier-backed flows: `registerPrebuilt` through the composed production verifier is a production path as of this addendum (the WIR001-P3 evidence rerun with production composition uses it).

## Post-merge closure (C001)
G5-residual (resume-prepare dispatch) was closed by #220's R2 addendum (PR #221 @ 615f15fd): the prepare kind rides the same bridge; no residual remains.
