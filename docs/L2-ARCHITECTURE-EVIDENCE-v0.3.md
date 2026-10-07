# L2 Architecture Evidence — runx / ECF v0.3

Status: **PARTIALLY_FROZEN**  
Planning baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Integration branch: `version/v0.3.0`  
AI Development Standard: `v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`  
Evidence date: 2026-09-29

## 0. Authority and evidence posture

Two requested/claimed planning inputs are absent from the repository at the baseline:

1. `docs/TASK-BREAKDOWN-PROMPT-v0.3.md` does not exist on `main`, and no commit history for that path was found.
2. `README.md` and `docs/ARCHITECTURE.md` refer to a frozen `ephemeral-compute-fabric-prd-v0.2-frozen.md`, but that file is not present in the repository.

Therefore this L2 does **not** invent product requirements for a missing v0.3 PRD/prompt. It evaluates the architecture actually implemented and evidenced by the repository, and freezes only facts that are supported by current source plus existing executable evidence. Product-scope restoration remains a planning-authority blocker for any new v0.3 feature semantics.

Primary project-local evidence:

- `README.md`
- `docs/ARCHITECTURE.md`
- `docs/VERIFICATION.md`
- `docs/INFRA.md`
- `docs/OPERATIONS.md`
- `docs/REVIEW-2026-09-21.md`
- `packages/contracts/**`
- `packages/control-plane/**`
- `packages/node-agent/**`
- `packages/network/**`
- `packages/spotpick/**`
- `packages/provider-aliyun/**`
- `packages/provider-tencent/**`
- `packages/woodpecker/**`
- resolved production-learning Issues `#1`–`#10`

External reference evidence used to challenge the design rather than select technology by popularity:

- HashiCorp Nomad architecture and heartbeat semantics: https://developer.hashicorp.com/nomad/docs/architecture and https://developer.hashicorp.com/nomad/docs/configuration/server
- Woodpecker CI 3.18 agent/autoscaler docs: https://woodpecker-ci.org/docs/administration/configuration/agent and https://woodpecker-ci.org/docs/administration/configuration/autoscaler
- Kubernetes Job retry/duplicate-start semantics: https://kubernetes.io/docs/concepts/workloads/controllers/job/
- AWS EC2 request idempotency: https://docs.aws.amazon.com/ec2/latest/devguide/ec2-api-idempotency.html
- SQLite WAL constraints: https://www.sqlite.org/wal.html

## 1. Architecture Drivers

1. **Ephemeral compute cost control.** Fixed capacity should be consumed first; elastic Spot capacity is acquired only when useful and must be reclaimed safely.
2. **Multi-provider lifecycle variance.** Aliyun ECS and Tencent CVM have materially different API shapes, lifecycle states, TTL behavior and failure modes.
3. **Unreliable distributed boundaries.** Client timeout does not imply provider failure; workers and control plane can be temporarily disconnected; cloud state can be transient.
4. **No-public-IP worker posture.** Workers should normally use private VPC connectivity and outbound control channels, with tightly bounded break-glass access.
5. **Deterministic recovery and cost safety.** Duplicate VM creation, orphan leases, stale workers and destructive GC are higher-impact failures than delayed progress.
6. **Generic jobs plus Woodpecker integration.** ECF owns compute/lease/runtime placement; Woodpecker remains an integration consumer rather than the source of ECF compute semantics.
7. **Immutable execution identity.** Runtime OCI digest and NodeImage revision must be recorded so evidence can identify what actually ran.
8. **Explainable scheduling and operations.** Placement, rejection, lease, cost, network and outcome evidence must be inspectable.
9. **Small operational footprint.** Current deployment favors one control-plane process, SQLite, private workers, and a TypeScript monorepo instead of operating a second general-purpose cluster scheduler.
10. **Security boundaries are release-relevant.** Public job submission, administrative authentication, metadata access, worker credentials, break-glass networking and Docker socket access can create direct cost/security impact.

## 2. Architecture Invariants already supported by evidence

### A1 — Contract-centric monorepo and composition root — FROZEN

Keep the current package boundaries: contracts, scheduling/lifecycle core, providers, control plane, agent, storage, network, Woodpecker adapter, admin and CLI composition root. Cross-package semantics flow through explicit contracts; `packages/cli` owns composition. No rewrite evidence exists that justifies collapsing or replacing this model.

### A2 — Server/control-plane + outbound worker-agent model — FROZEN

Keep the current control-plane/agent shape. Nomad independently demonstrates the same mature separation: servers accept jobs/manage placement; clients register, heartbeat and execute assignments. Current runx real-worker evidence additionally proves this topology works with private cloud workers.

### A3 — Write-ahead lease + deterministic acquire token + ownership-guarded release — FROZEN

Keep the current lease durability and idempotency model. Production Issues `#3` and `#7` show why timeout/transient-state handling must be conservative. AWS EC2's documented idempotency model independently supports stable client-token retries for asynchronous mutating requests.

Required invariant:

```text
persist intent before provider mutation
+ deterministic operation identity
+ observe/reconcile before destructive rollback
+ release is idempotent and ownership guarded
```

### A4 — Epoch fencing + heartbeat grace — FROZEN

Keep epoch fencing and explicit transient/grace handling. Issue `#3` proves a provider can transiently report a misleading intermediate state; Nomad documents the general trade-off that overly aggressive heartbeat failure detection can replace healthy work during temporary failures.

### A5 — Generic Job execution is at-least-once, not exactly-once — FROZEN

`JobService.requeueForRetry()` already refuses automatic retry when `side_effects=external` and allows retry only for `none|idempotent`. Preserve this semantic and make it explicit in user/operator documentation.

Do **not** claim exactly-once execution. Kubernetes Job documentation explicitly notes that even a one-pod Job may sometimes start the same program twice. ECF should guarantee safe operation identity/reconciliation, while callers with side effects must supply idempotency or opt out of automatic replay.

### A6 — Single-active control plane + local SQLite for v0.3 baseline — FROZEN FOR CURRENT SCOPE

The current `Store` abstraction has a single `SqliteStore` implementation using `node:sqlite DatabaseSync`. Keep this as an intentional **single-active-control-plane** architecture for the current v0.3 hardening baseline; do not present it as HA/multi-writer.

SQLite WAL can improve same-host reader/writer concurrency, but official SQLite documentation still permits only one writer and requires WAL users to share a host. Therefore WAL is an implementation option, not an HA design.

Escape hatch: preserve the `Store` port so a future Postgres implementation can be introduced if a frozen product scope requires active-active/multi-node control plane operation.

If a restored v0.3 PRD requires control-plane HA, A6 must be reopened.

### A7 — Official Alpine UEFI worker image + immutable revision; TS agent retained — FROZEN

Issues `#1`, `#4`, `#5` and `#8` provide real environment evidence for the current Alpine UEFI image/bootstrap direction and the failure modes of earlier image approaches. The TypeScript node-agent has already run through real provider and local E2E paths. No evidence justifies a v0.3 language rewrite to Go/Rust.

Image creation must remain deterministic enough to produce explicit provenance/revision identity and must validate the exact boot/bootstrap path.

### A8 — Woodpecker remains an adapter/integration lane — FROZEN

Keep the custom Woodpecker integration outside ECF core scheduling semantics. Current production learning in Issues `#6` and `#7` shows that Woodpecker version/API behavior must be isolated behind an adapter. Woodpecker 3.18's own documentation labels its autoscaler as not feature-complete, so replacing current ECF provider-specific scaling with an assumed complete upstream abstraction is not justified.

### A9 — Trusted worker boundary; Docker-socket Woodpecker agents are not an untrusted sandbox — FROZEN

Current Woodpecker agents mount/use the host Docker socket. Treat those workers as trusted/single-tenant execution capacity. Do not market this as hostile multi-tenant isolation.

Future untrusted multi-tenant execution requires a separate architecture decision and isolation evidence (for example VM/microVM/gVisor/Kata class), not a flag change.

## 3. Architecture UNKNOWNs and disposition

| ID | UNKNOWN | Impact | Evidence disposition | Freeze effect |
|---|---|---|---|---|
| U-01 | Does the real worker → regional egress path enforce per-job egress class, metadata blocking, byte/cost limits and terminate/throttle semantics rather than only calculate policy/accounting? | Security, cost, public contract, failure semantics | **EXECUTABLE_DEMO_REQUIRED (E3)** | Network hard-Gate architecture fact is NOT FROZEN until the demo resolves it. |
| U-02 | Does v0.3 product scope require control-plane HA/multi-active semantics? | Persistence architecture | **BLOCKED BY MISSING SCOPE AUTHORITY** | Current single-active SQLite fact may be used only for the current hardening scope. Reopen if restored scope says HA. |
| U-03 | Is a Go/Rust agent required for v0.3 correctness? | Runtime implementation | **STATIC/EXISTING EXECUTABLE EVIDENCE SUFFICIENT: NO** | TS agent remains; no rewrite task. |
| U-04 | Is the current Alpine UEFI image direction viable on the deployed Aliyun path? | Node image | **EXISTING E3 EVIDENCE SUFFICIENT: YES** | Freeze current image baseline. |
| U-05 | Can Woodpecker be delegated entirely to its upstream autoscaler without losing required provider/private-network behavior? | Integration architecture | **STATIC + PROJECT EVIDENCE SUFFICIENT: NO** | Keep ECF adapter; upstream may be revisited later. |
| U-06 | Are break-glass EIP ownership and node-image/operator registries durable/reconcilable across admin/control-plane restart? | Cost/security recovery | **KNOWN GAP, NOT AN UNKNOWN** | Production hardening task required; no architecture demo needed to discover the failure. |
| U-07 | Is default `admin/admin` bootstrap safe for deployments that can later be publicly exposed? | Security | **KNOWN DEFECT, NOT AN UNKNOWN** | Must be removed/hardened; independent review required. |

### U-01 required Research Demo

Hypothesis to validate:

> Given a private worker with a job-bound network policy, traffic that violates the egress class or metadata deny set is blocked, and crossing the configured byte/cost limit produces the declared throttle/terminate outcome; after worker/gateway restart the same policy identity remains fail-closed and evidence records the observed enforcement exactly once per enforcement action.

Evidence strength: **E3 — Real Environment / Failure Evidence**.

Real under test must include the actual worker network path and the actual enforcement component chosen for production. A pure `DestinationClassifier`, generated config string or fake proxy is insufficient.

Minimum scenarios:

- `none`: no external dependency egress;
- `registries`: allowed dependency endpoint succeeds and unrelated endpoint fails;
- `allowlist`: listed destination succeeds, unlisted destination fails;
- metadata endpoints are denied regardless of class;
- byte threshold crossing produces the declared enforcement action;
- gateway unavailable/restart path fails closed according to frozen semantics;
- evidence includes policy/job/lease identity and measured counters;
- no secret/token leakage in logs/evidence.

Mandatory `What was NOT proven` must exclude any property not directly exercised (throughput scale, all clouds, hostile-tenant sandboxing, etc.).

## 4. Current-state findings

### What is already strong

- Real Aliyun and Tencent lease lifecycle evidence exists, including idempotent acquire/release and provider-specific degradation behavior.
- The scheduler/lease/agent split has survived real provider anomalies and has accumulated targeted regression tests.
- `JobService` explicitly separates retryable idempotent work from external-side-effect work.
- Private-worker and Woodpecker real deployments have generated concrete failure evidence rather than relying only on mocks.
- Provider-specific SDK behavior is mostly isolated behind adapters.

### Gaps that must not be hidden by the existing PASS counts

1. **Network enforcement evidence gap.** `packages/node-agent/src/accounting.ts` explicitly says real per-flow enforcement/accounting is the Regional Egress Gateway's responsibility. Current policy/compiler code proves policy generation, not that real packets are denied/throttled/terminated per job.
2. **Planning authority gap.** The repository lacks its referenced frozen PRD and the requested v0.3 breakdown prompt, so new product semantics cannot be safely reconstructed.
3. **Standard-adoption gap.** Baseline `main` had no `.dev-standard/VERSION`; v0.3 integration now pins the standard explicitly.
4. **Security bootstrap gap.** `AdminStore.ensureBootstrapAdmin()` still falls back to `admin/admin`; a manually rotated production credential does not make this safe as a reusable deployment default.
5. **Restart reconciliation gap.** Historical review evidence identifies in-memory EIP ownership and node-image registry behavior. These states must either become durable or be reconstructable from provider/control-plane facts after restart.
6. **Single-control-plane limitation.** Current SQLite design is correct only when the deployment intentionally remains single-active. It must not be scaled horizontally by simply starting another writer.
7. **Isolation boundary.** Host Docker socket access means Woodpecker execution is trusted capacity, not a security sandbox.

## 5. Candidate patterns and evidence

| Pattern | Strengths for runx | Costs / failure modes | Disposition |
|---|---|---|---|
| Evolve current ECF control plane + agent + provider adapters | Preserves validated multi-cloud lifecycle semantics, placement evidence, private-worker topology and current monorepo ownership | Must own reconciliation, network enforcement and operational correctness | **SELECTED** |
| Re-platform generic jobs onto Kubernetes Jobs | Mature workload primitives and ecosystem | Introduces a cluster substrate, does not remove at-least-once/idempotency concerns, and requires new provider/node autoscaling/evidence integration | Not justified for v0.3 hardening |
| Re-platform onto Nomad | Architecturally similar server/client/heartbeat model and mature scheduler | Re-implements/migrates ECF-specific provider lifecycle, placement evidence and Woodpecker integration; rewrite risk exceeds current evidence | Reference pattern, not selected |
| Provider-native batch/serverless per cloud | Offloads some lifecycle operation | Fragments semantics across clouds and weakens one portable contract/control plane | Not selected for current multi-cloud objective |

## 6. Recommended Architecture

```text
                        +-----------------------+
Generic Job / Woodpecker|      Control Plane    |
----------------------->| API / Job / Scheduler |
                        | Lease / Evidence       |
                        | single-active Store    |
                        +-----+-----------+------+
                              |           |
                provider ops  |           | outbound agent protocol
                              v           ^
                  +----------------+   +------------------+
                  | Provider Ports |   | Private Workers  |
                  | Aliyun/Tencent |   | Node Agent       |
                  +----------------+   | Runtime Executor |
                                       +--------+---------+
                                                |
                                                v
                                       +------------------+
                                       | Regional Egress  |
                                       | Enforcement Gate |
                                       +------------------+
```

Key rules:

- Control plane is the authority for Job/Lease/Assignment/placement evidence.
- Provider APIs are side-effecting ports guarded by deterministic operation identity and reconciliation.
- Workers initiate outbound control traffic; public inbound is not normal operation.
- Regional egress is a real enforcement boundary, not merely an accounting helper. Its exact production mechanism remains UNFROZEN until U-01 E3 evidence exists.
- Woodpecker consumes ECF compute through an adapter; it does not own ECF lease state.
- SQLite remains single-active, local-disk persistence for this scope; future HA requires a different persistence decision.
- Trusted Docker-socket workers remain explicitly trusted-only.

## 7. Key ADRs / invariants

| ADR | Decision |
|---|---|
| ADR-001 | Preserve package/contract boundaries and CLI composition root. |
| ADR-002 | Preserve control-plane/outbound-agent topology. |
| ADR-003 | Provider mutations use write-ahead intent, deterministic idempotency identity, observe/reconcile and ownership-guarded cleanup. |
| ADR-004 | Job execution semantics are at-least-once; only `none|idempotent` work may auto-retry. |
| ADR-005 | v0.3 hardening baseline is single-active control plane with local SQLite; no implicit HA claim. |
| ADR-006 | Real network enforcement belongs to a regional gateway/enforcement boundary; implementation choice pending U-01 E3 evidence. |
| ADR-007 | Woodpecker remains an integration adapter and version-specific behavior stays isolated. |
| ADR-008 | Official Alpine UEFI image + immutable revision and the current TS agent remain the v0.3 worker baseline. |
| ADR-009 | Docker-socket workers are trusted execution capacity only. |
| ADR-010 | Security bootstrap and operator-resource ownership must be fail-closed and restart-reconcilable. |

## 8. Migration / hardening plan

1. **Governance checkpoint** — pin the standard, restore a canonical v0.3 scope/PRD authority, and keep this L2 linked to exact source identity.
2. **Independent hardening lanes** — security bootstrap, durable/reconciled operator state, SQLite single-active operational safeguards, image/bootstrap determinism and Woodpecker adapter guardrails can proceed without waiting on U-01 once their scope is frozen.
3. **Network Research Demo** — resolve U-01 on the real production path before freezing network enforcement semantics.
4. **Network contract + implementation** — only after the demo decides the enforcement mechanism/observables.
5. **Convergence/integration** — central wiring remains owned by the CLI/control-plane composition lane rather than edited concurrently by every lane.
6. **Exact-SHA Validation** — run deterministic repository checks plus required real-provider/network/Woodpecker/restart Critical Journeys on the integrated candidate.
7. **Closure** — update README/ARCHITECTURE/OPERATIONS/VERIFICATION so claims match evidence, then perform version closure/release qualification separately from Task-level PASS.

## 9. Architecture risks / open questions

- **R1 High — network policy claim can exceed real enforcement.** U-01 must remain fail-closed and unfrozen until E3 evidence exists.
- **R2 High — public/admin security regression.** Bootstrap credentials and auth routes have direct cost/control-plane impact.
- **R3 High — orphan cost/security resources after restart.** Break-glass EIP and image/operator state must be durably owned or reconciled.
- **R4 Medium — SQLite operational misuse.** A future operator may start multiple active control planes despite the current store semantics; configuration/startup should make the single-active limitation explicit.
- **R5 Medium — Woodpecker version drift.** API replacement semantics, labels, clone/plugin behavior and agent environment names have already caused production defects.
- **R6 Medium — documentation drift.** README status and old review notes can lag actual production behavior; release closure must reconcile claims.
- **R7 Scope blocker — missing v0.3 authority.** New product behavior must not be inferred from the absent `TASK-BREAKDOWN-PROMPT-v0.3.md`.

## 10. Explicit Architecture Contradictions

None proven.

The missing scope authority and U-01 evidence gap are blockers/unknowns, not proof that the product is impossible.

## 11. Task DAG lane hints

| Lane | Stable input / ownership | Safe parallel work | Must serialize / converge |
|---|---|---|---|
| governance | standard pin, scope authority, L2/Task DAG docs | scope restoration, repo agent entry | must precede product-semantic implementation |
| security | admin/API/auth/bootstrap boundaries | credential bootstrap hardening and exposure guard | central config wiring at integration |
| control-plane-durability | Store/reconciliation/operator resource ownership | EIP/image registry persistence/reconciliation; single-active safeguards | schema/contracts before integration if changed |
| network-research | current network contract + real deployed path | E3 Research Demo only | freezes ADR-006 before network production work |
| network-contract | result of U-01 | policy identity/enforcement event/evidence contract | before network core implementation |
| network-core | frozen network contract | gateway/worker enforcement | converges with control-plane/agent wiring |
| woodpecker | adapter/bootstrap/labels | adapter hardening and deterministic bootstrap checks | central composition at integration |
| image-platform | Alpine image scripts/manifests | deterministic image/provenance/bootstrap validation | provider-specific real validation later |
| validation | frozen contracts and declared gates | fixtures, failure scenarios, validation harness preparation | final exact-SHA runs wait for integrated candidate |
| integration | CLI/control-plane composition root | none while upstream contracts are mutable | explicit convergence point for all production lanes |

The intent is maximum **safe** parallelism: lanes that own disjoint packages/docs can proceed concurrently, while shared contracts and central composition are explicitly serialized.

## 12. L2 freeze statement

Frozen now: **ADR-001/002/003/004/005/007/008/009/010 and their stated boundaries**.

Not frozen:

- **ADR-006 production network enforcement mechanism/semantics**, pending U-01 E3 Research Demo.
- **Any new v0.3 product semantics that depend on the missing scope/PRD authority**.

Accordingly, the subsequent Task DAG may plan the whole dependency shape, but must not mark network-production work or invented product-scope work READY until those prerequisites are resolved.
