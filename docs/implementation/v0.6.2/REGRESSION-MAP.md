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
| F-D06 | `packages/node-agent/test/oci-gated-runtime-owner-fence.test.ts` + runner docker-scope negatives — container cleanup scoped to the current execution identity (a foreign job's container survives). |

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
| F-F02 | `packages/control-plane/test/v06-service-control.test.ts` + `packages/node-agent/test/v06-service-stop.test.ts` — STOP retry bounded and truthful. |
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
| F-I03 | `scripts/test-profile.mjs` explicit platform profiles; the 9 POSIX-only Windows failures and the CQ00 `/proc/self/fd` report-listing assertion carry visible `PLATFORM GATE (T12, F-I03)` declarations (`it.skipIf(process.platform !== "linux")`) — individually gated, Linux runs them fully; Windows reports visible skips; nothing deleted. The file-backed SQLite environment-store leg runs in BOTH profiles (`RUNX_ENV002_FILE_SQLITE=1`); only the restricted launcher is NOT_RUN on Windows. |
| F-I04 | `README.md` ("Current development and qualification status") and `docs/README.md` ("Current v0.6.2 status — four independent judgments" + capability support matrix) separate source completion / deterministic validation / real-environment qualification / RELEASE; [REAL-ENVIRONMENT](REAL-ENVIRONMENT.md) records Tencent PARTIAL PASS and, after balance recovery, Aliyun PARTIAL PASS with stock-refusal and timestamp fixes verified, while remaining environment gates stay NOT_RUN/BLOCKED; docs-link/source-command sanity executed (relative links verified, `pnpm test`/`test:linux`/`test:windows` commands as documented). |

## Deferred review follow-ups (named explicitly, per T12 brief)

| Follow-up | Disposition |
| --- | --- |
| Pool positive revision-read | **Closed by T10** (adjacent pin in `packages/control-plane/test/environment-agent-registry-revision-tenancy.test.ts`, describe "T02 F-A05 — leaseless pool-token revision-read tenancy (adjacent T10 pin)"): positive "pool token with a live owned fixed_pool allocation reads its own READY revision (200)" plus negatives "pool token denies a foreign-tenant revision indistinguishably (404)" and "pool token with no owned allocation resolves no tenant authority (404)". |
| GateRuntime atomic heartbeat writer | Closed by T11: `packages/network/test/gate-heartbeat.test.ts` — concurrent-writer / exact-positional-argv / rename-failure / withdraw oracles (7 tests). |
| T02 constant-time test-oracle weakness | **Closed in T12 R2** (controller-authorized adjacent test-only edit): `packages/control-plane/test/application-gateway-query.test.ts` oracle "pins the real verifier mechanism and call path: constantTimeEquals uses timingSafeEqual on the proof" — source mechanism assertion (`constantTimeEquals` converts both operands via `Buffer.from` and compares with `timingSafeEqual(leftBuf, rightBuf)`; proof path calls `constantTimeEquals(assertion.proof, expected)`; no plain equality) plus a real-verifier oracle (`createHmacApplicationAssertionVerifier.verify` accepts a correctly signed assertion and rejects a same-length tampered proof). No production edit, no wall-timing assertion. |

## Real-environment dispositions (closure truthfulness)

Real-environment results are recorded in [REAL-ENVIRONMENT](REAL-ENVIRONMENT.md): Tencent BF1/SA2 are PARTIAL PASS (actual spot acquire/running/idempotent replay/guest heartbeat+systemd fence/release, with ActionTimer `unsupported`); after balance recovery Aliyun is PARTIAL PASS (provider/guest/replay/AutoReleaseTime renewal/release, with stock-refusal and timestamp fixes verified). All three resource sets have zero residue. Public ingress/EIP, multi-host NFS/host-route, full privileged SSH composition and the sweeper/reaper fallback remain **NOT_RUN/BLOCKED**. No document claims production qualification or RELEASE.
