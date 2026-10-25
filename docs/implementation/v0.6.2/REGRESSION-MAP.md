# runx v0.6.2 — T12 Regression Map (findings → named regression evidence)

Status: T12 closure artifact (Issue #615). Mandatory input: [REVIEW-FINDINGS.md](REVIEW-FINDINGS.md) — every finding ID below maps to either (a) an existing **named regression test** executed by the deterministic profiles (`scripts/test-profile.mjs`, `pnpm test` / `pnpm run test:linux`), or (b) an explicitly documented **real-environment NOT_RUN/BLOCKED owner**. No ID is left unmapped; nothing here claims real-environment qualification.

Scope note: mapping cites test files and named tests as they exist at the T12 pre-merge HEAD (branch `task/runx-i615-kimi`). Named tests are the pin; where a whole suite enforces the finding, the suite name is given with the specific oracle where one exists.

Legend — Environment owners: **LV** = local validator (Linux nonroot exact tuple), **CTRL** = controller-owned integration/closure or release authority. Real cloud / privileged systemd / public ingress / multi-host gates are recorded NOT_RUN/BLOCKED per [VALIDATION.md](VALIDATION.md) §1/§4, never inferred from unit/container evidence.

## A. Admin and tenant security (T01)

| ID | Named regression evidence |
| --- | --- |
| F-A01 | `packages/admin/test/admin-security-t01.test.ts` — runtime role validation at mint/readback/authorization (unknown role refused; legacy invalid token refused). Reinforced by `packages/admin/test/security-tenant-scope.test.ts`. |
| F-A02 | `packages/admin/test/admin-security-t01.test.ts` — login `next` redirect negatives (`//host`, external, encoded bypasses). |
| F-A03 | `packages/admin/test/admin-security-t01.test.ts` + `packages/admin/test/console-observations*.test.ts` — summary failure-vs-empty marker and UI red-dot cannot clear on unknown data. |
| F-A04 | `packages/admin/test/admin-security-t01.test.ts` — bounded login failure counter/backoff; async (bounded) password hashing path. |
| F-A05 | `packages/control-plane/test/environment-agent-registry-revision-tenancy.test.ts` — agent-facing runtime-revision reads enforce lease/tenant/visibility/READY (foreign/denied negatives); `packages/control-plane/test/environment-agent-registry.test.ts` (revision read through `RuntimeRevisionService` with tenant/admin authority). |

## B. Application protocol (T02)

| ID | Named regression evidence |
| --- | --- |
| F-B01 | `packages/admin/test/application-api.test.ts`, `packages/admin/test/application-api-subject-binding.test.ts`, `packages/control-plane/test/application-gateway.test.ts` — both sides consume the shared contracts envelope. |
| F-B02 | `packages/admin/test/application-api-query-auth.test.ts`, `packages/control-plane/test/application-gateway-query.test.ts` — domain-separated query signing; tampered query rejected, unsigned channel absent. |
| F-B03 | `packages/control-plane/test/application-gateway-query.test.ts` — bounded assertion window and nonce retention not extendable by caller-selected far-future expiry. |
| F-B04 | `packages/control-plane/test/application-gateway-query.test.ts` — malformed/oversized/ambiguous queries fail closed; valid pagination/filter e2e. |

## C. Acquire, lease and provider recovery (T03/T05 for F-C08)

| ID | Named regression evidence |
| --- | --- |
| F-C01 | `packages/control-plane/test/leases.test.ts`, `allocation-restart.test.ts`, `scheduler.test.ts`, `jobs.test.ts` — restart/unknown-outcome replay resumes the same durable effect/lease/token through admission. |
| F-C02 | `packages/control-plane/test/sweeper.test.ts`, `leases.test.ts` — abandoned `Requested`/`Acquiring` recovery/GC semantics. |
| F-C03 | `packages/provider-tencent/test/` recovery suites — duplicate-token recovery refuses ID-less bind; ownership/currentness reconciliation + deadman before success. |
| F-C04 | `packages/provider-tencent/test/` — response-loss classified indeterminate; resource-ID-less success unrepresentable. |
| F-C05 | `packages/provider-aliyun/test/` — GC covers all configured regions with per-region isolation. |
| F-C06 | `packages/spotpick/test/` — outage result never served as healthy capacity; cache bounded; degraded state surfaced. |
| F-C07 | `packages/control-plane/test/leases.test.ts` + release/observe race oracles — terminal-state/cancellation invariants under observe/release/cancel races; environment leases retain real tenant. |
| F-C08 | `packages/control-plane/test/woodpecker.test.ts` — named oracle: "retry_later (indeterminate) stops candidate expansion and returns the same-key lease without a second provider effect (F-C08)" (plus definitive-failure contrast oracle). |

## D. Worker execution, network and artifacts (T08)

| ID | Named regression evidence |
| --- | --- |
| F-D01 | `packages/node-agent/test/main-wiring.test.ts`, `runner.test.ts`, `environment-runner.test.ts` — both lanes route through the shared ExecutionSupervisor. |
| F-D02 | `packages/node-agent/test/runner-gate.test.ts`, `environment-runner.test.ts` — gated Environment lane budget/counter/heartbeat monitoring, fail-closed monitor failure. |
| F-D03 | `packages/node-agent/test/watchdog-process-independence.test.ts` — named oracle: "agent process SIGKILLed → watchdog process alive → stale heartbeat → verified cut receipt"; `packages/network/test/gate-watchdog.test.ts`. Real process-tuple re-verification on integrated SHA: **LV/CTRL** (Linux nonroot). |
| F-D04 | `packages/node-agent/test/reaper.test.ts`, runner process-tree abort oracles — descendant abort; owned-leftover-only restart cleanup. |
| F-D05 | `packages/storage/test/artifacts-bounds.test.ts` — object/count/total-byte limits; oversize → typed error. |
| F-D06 | `packages/node-accounting` docker-scope negatives → `packages/node-agent/test/runner.test.ts` / owner-fence oracles — cleanup scoped to current execution identity (foreign container survives). |

## E. Woodpecker and relay (T05)

| ID | Named regression evidence |
| --- | --- |
| F-E01 | `packages/woodpecker/test/` http deadline suites — whole-request deadline covers response body; stalled body cannot stop the scaler loop. |
| F-E02 | `packages/woodpecker/test/` scaler mutation-retry/reconciliation suites — `createAgent` deterministic identity; blind POST retries cannot accumulate duplicates. |
| F-E03 | `packages/contracts/test/woodpecker-bootstrap.test.ts`, `packages/control-plane/test/woodpecker.test.ts` — reserved-key injection negatives (newline, `KEY=VALUE` smuggling, EnvironmentFile metacharacters). |
| F-E04 | `packages/relay-npm/test/relay-npm.test.ts`, `packages/relay-pypi/test/` — fallback reaches only configured authority origin, serves only after verified integrity, refuses mismatch/untrusted, never healthy-caches outage. |

## F. Existing Service and SSH findings (T04/T07)

| ID | Named regression evidence |
| --- | --- |
| F-F01 | `packages/control-plane/test/v06-service-lifecycle.test.ts`, `v06-service-start.test.ts` — RUNNING intent-binding to actual accepted intent. |
| F-F02 | `packages/control-plane/test/v06-service-stop.test.ts` + node-agent `v06-service-stop.ts` suites — STOP retry bounded and truthful. |
| F-F03 | `packages/control-plane/test/v06-service-running-publisher.test.ts`, `packages/node-agent/test/oci-gated-runtime*.test.ts` — bounded RUNNING proof retry on both CP and node-agent gated-runtime evidence sides. |
| F-F04 | `packages/control-plane/test/` v06-ssh grant/currentness suites — revoke fence callback + duplicate-read reduction. |
| F-F05 | `packages/cli/test/v06-ssh-trusted-composition.test.ts` — revoke callback → startup reconcile → sweep → watchdog run through production serve/compose wiring; peer/socket negatives in `v06-ssh-peer-bound-admission.test.ts` / `v06-ssh-gateway-ipc.test.ts`. Real systemd/live-session tuple: **NOT_RUN/BLOCKED — CTRL** (never claimed from unit evidence). |
| F-F06 | `scripts/quality/contracts-import-guard.test.mjs` — guard sweeps every `packages/<name>/src` tree: zero real violations; planted fixture (value/type/re-export/multi-depth) always reported. Runs in both platform profiles. |

## G. Admin, storage and read-side bounds (T06)

| ID | Named regression evidence |
| --- | --- |
| F-G01 | `packages/storage/test/cache.test.ts` — tenant-scoped eviction; evict-one-tenant leaves other tenants and shared immutable entries intact. |
| F-G02 | `packages/admin/test/read-operations.test.ts`, `read-workloads.test.ts`, `local-reports.test.ts` + CP `api.test.ts` listLogs LIMIT — bounded incremental reads/pagination, no whole-history re-render. |
| F-G03 | `packages/storage/test/oss.test.ts` — signed-URL TTL bounds enforced with typed errors at write and sign time. |

## H. Structural quality and architecture (T09/T10/T11)

| ID | Named regression evidence |
| --- | --- |
| F-H01 | `packages/control-plane/test/store-extraction-identity.test.ts`, `store-single-active.test.ts`, `store-enforcement.test.ts` — repository/UoW split behind the compatibility facade; one handle/transaction owner. |
| F-H02 | `packages/admin/test/route-inventory.test.ts` — same verb/URL/status/escaping matrix pre/post split; facade re-export identity. |
| F-H03 | `scripts/quality/cq10-runtime-graph.test.mjs` + T11 module-cycle guard — both known runtime import cycles stay eliminated (erased `import type` edges not misreported; UNKNOWN resolution not accepted as acyclic proof); registry command/presence/bridge split covered by `packages/control-plane/test/environment-agent-registry.test.ts`. |
| F-H04 | `packages/storage/test/reuse-extraction-identity.test.ts`, `packages/network/test/gate-heartbeat.test.ts` — F0 extraction identity oracles for `ReuseObjectStore` and `GateRuntime` heartbeat lifecycle. |

## I. Tests, CI, documentation (T12)

| ID | Named regression evidence |
| --- | --- |
| F-I01 | `.woodpecker/v06-release-regression.yaml` — fires on real `main` + `version/v0.6.2` (manual too), pinned Node 24.21.0 / pnpm 10.15.1, frozen lockfile, per-command real exit codes, runs the full Linux profile. First live CI run on the integration branch: **CTRL**. |
| F-I02 | Root `package.json` `test` → `scripts/test-profile.mjs`: default profile now includes quality TS (CQ00, `scripts/quality/vitest.config.ts`), all three CQ10 `*.test.mjs` suites, the contracts import guard, and (Linux profile) `packages/cli/restricted-source-only.node-tests.mjs` — no `.test.mjs` blind spot remains. |
| F-I03 | `scripts/test-profile.mjs` explicit platform profiles; the 9 POSIX-only Windows failures and the CQ00 `/proc/self/fd` report-listing test carry visible `PLATFORM GATE (T12, F-I03)` declarations (`it.skipIf(process.platform !== "linux")`) — Linux runs them fully; Windows reports visible skips; nothing deleted. |

## Deferred review follow-ups (named explicitly, per T12 brief)

| Follow-up | Disposition |
| --- | --- |
| Pool positive revision-read | Covered positively for the pool role in `packages/control-plane/test/runtime-revisions.test.ts` (pool-role node revision resolution, lines around the `role: "pool"` registration oracle). No dedicated pool-path-only positive exists in `packages/control-plane/test/pool.test.ts`; recorded as a **known coverage gap, owner CTRL** (test-only follow-up, non-blocking). |
| GateRuntime atomic heartbeat writer | Closed by T11: `packages/network/test/gate-heartbeat.test.ts` — concurrent-writer / exact-positional-argv / rename-failure / withdraw oracles (7 tests). |
| T02 constant-time test-oracle weakness | **Known weakness, not repaired in T12.** `packages/control-plane/test/application-gateway-query.test.ts` oracle "keeps proof comparison constant-time-shaped (timingSafeEqual on equal-length buffers)" exercises `node:crypto` primitives directly and does not pin the verifier module's mechanism; a repair requires editing a control-plane test outside T12's allowed write set. Owner: **CTRL follow-up** (mechanism-pinning oracle, e.g. module-source mechanism assertion or behavioral probe). Not a product-code gap claim. |

## Real-environment dispositions (closure truthfulness)

Real cloud (Aliyun/Tencent), privileged systemd/live-session, public ingress/EIP, multi-host NFS/host-route and production deployment gates remain **NOT_RUN/BLOCKED** with owners per [VALIDATION.md](VALIDATION.md) §4 — no doc in this directory claims production qualification, and RELEASE remains a separate controller/release-authority decision.
