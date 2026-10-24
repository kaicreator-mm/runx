# runx v0.6.2 — Validation Plan

Status: FROZEN PLANNING — this file defines acceptance/evidence rules for the 12 Task Packs. **It records no executed result.** Every gate mentioned below starts life as NOT_RUN; nothing here may be read as PASS, and no test has been executed as part of producing this plan.
Authority: [SCOPE](SCOPE.md) §2/§4, [TASK-PACKS](TASK-PACKS.md) acceptance per pack, ADS Validation Standard (gate states PASS/FAIL/BLOCKED/NOT_RUN/NOT_APPLICABLE; Validation Tuple `<exact SHA> × <real platform> × <runtime/toolchain> × <profile>`).

## 1. Gate-state and evidence rules (binding for every pack)

- **Exact SHA:** every reported result binds `tested_sha` = the exact checked-out commit (the PR HEAD at execution), plus branch as auxiliary metadata only. Evidence never moves to another SHA by assertion; a changed HEAD invalidates current-SHA evidence for affected gates (old evidence stays historical). BASE/merge-result drift needs an explicit validation-impact decision; `affected`/`unknown` ⇒ rerun.
- **Real exit codes:** commands are recorded with the actual command line and its actual exit code. Pipelines must preserve the subject's exit code (`${PIPESTATUS[0]}` or no pipe); `cmd | tail`/`| tee` exit codes are not evidence. Log files are retained with failure output (redacted, but not truncated to uselessness).
- **No PASS without execution; deterministic FAIL is not erased by a later incidental PASS**; retry/timeout bounds are not gate verdicts; infrastructure unavailability is neither product FAIL nor PASS.
- **NOT_RUN vs BLOCKED:** NOT_RUN = has not executed; BLOCKED = a real prerequisite/environment/tool prevents execution. Real cloud, privileged systemd/live-session, public ingress/EIP, multi-host and production deployment gates **must** be recorded NOT_RUN (never attempted) or BLOCKED (attempted, prevented) — they are **never** recorded NOT_APPLICABLE by default, never silently skipped, and never inferred from unit tests or local containers.
- **Environment-tuple floor:** local deterministic runs record host role (Builder vs local validator), OS/uid/arch, Node/pnpm versions (`node -v` first line in logs; multi-version PATH must be front-loaded, not launcher-swapped), profile name, enabled env gates (e.g. `RUNX_ENV002_FILE_SQLITE=1` recorded as actually enabled), and working-tree cleanliness.
- **Secrets:** no tokens, private keys, signed URLs (including query strings) or raw sensitive bodies in logs/evidence; redact before durable logging.

## 2. Validation layering (concern scope for every leaf)

| Layer | Owner | Content |
| --- | --- | --- |
| L0 concern | each pack's Builder | touched-surface typecheck + targeted suites + new regression tests (Windows dev posture, advisory speed) |
| L1 concern (authoritative local) | local validator | same concern set on Linux nonroot × Node 24.21.0/pnpm 10.15.1 exact tuple; live SQLite/permission-sensitive suites belong here |
| L2 review | required reviewer per pack | exact-HEAD diff vs acceptance; security/transaction/crypto review context where the pack names it |
| integration | controller-owned | cross-component assembly, shared wiring journeys, full deterministic regression on integrated SHAs |
| closure / release | controller-owned | final integrated SHA full profiles + real-environment dispositions + release verdict (outside T01–T12) |

A leaf task does not own full repository regression; cost never weakens a gate that is intrinsic to the concern (e.g. store locking behavior for T10 stays concern-owned even when expensive).

## 3. Per-task targeted test/command suggestions

Commands use the workspace runner layout (repo root; adjust file lists to what the branch actually touches — these are scope suggestions, not frozen command lines). Suggested evidence record per run: `tested_sha`, host, `node -v`, pnpm version, command, exit code.

- **T01 admin-security**
  - `pnpm --filter @ecf/admin typecheck`
  - `node node_modules/vitest/vitest.mjs run packages/admin/test/admin.test.ts packages/admin/test/read-operations.test.ts packages/admin/test/security-tenant-scope.test.ts` + new regression files (role mint/readback/authorization, redirect negatives, summary failure-vs-empty, login abuse bounds). UI indicator behavior: extend `packages/admin/test/console-observations*.test.ts` where the red-dot projection lives.
- **T02 app-protocol-tenancy**
  - `pnpm --filter @ecf/contracts typecheck && pnpm --filter @ecf/admin typecheck && pnpm --filter @ecf/control-plane typecheck`
  - `node node_modules/vitest/vitest.mjs run packages/control-plane/test/application-gateway.test.ts packages/control-plane/test/application-gateway-subject-binding.test.ts packages/control-plane/test/application-gateway-context-upload.test.ts packages/control-plane/test/environment-agent-registry.test.ts packages/admin/test/application-api.test.ts packages/admin/test/application-api-subject-binding.test.ts packages/admin/test/application-assertion-codec-exports.test.ts` + new regressions: domain-separated query signing (query tamper, domain-confusion, unsigned-channel-absent), existing **no-query assertion vectors byte-identical**, bounded window/nonce retention, registry revision-read lease/tenant/visibility/READY negatives.
- **T03 acquire-recovery**
  - `pnpm --filter @ecf/control-plane typecheck && pnpm --filter @ecf/provider-tencent typecheck && pnpm --filter @ecf/provider-aliyun typecheck && pnpm --filter @ecf/spotpick typecheck`
  - `node node_modules/vitest/vitest.mjs run packages/control-plane/test/leases.test.ts packages/control-plane/test/sweeper.test.ts packages/control-plane/test/scheduler.test.ts packages/control-plane/test/allocation.test.ts packages/control-plane/test/allocation-restart.test.ts packages/control-plane/test/jobs.test.ts` (+ `jobs-revision-binding`, `resume-orchestration`, `release-orchestration` as touched) + provider recovery/GC suites (`packages/provider-tencent/test/`, `packages/provider-aliyun/test/`) + `packages/spotpick/test/` offer-cache/lease suites + new regression tests (restart replay through admission, abandoned-state sweep, no-ID-less bind, region coverage, outage-not-cached, tenant races). Real cloud gates: **NOT_RUN/BLOCKED only**.
- **T04 service-lifecycle**
  - `pnpm --filter @ecf/control-plane typecheck && pnpm --filter @ecf/node-agent typecheck`
  - targeted `v06-service-*.test.ts` under `packages/control-plane/test/` (start/stop/lifecycle/running-publisher/command-owner/control) + `node node_modules/vitest/vitest.mjs run packages/node-agent/test/oci-gated-runtime.test.ts packages/node-agent/test/oci-gated-runtime-runner.test.ts packages/node-agent/test/oci-gated-runtime-owner-fence.test.ts` + new intent-binding/STOP-retry/bounded-proof regressions (CP and node-agent sides).
- **T05 woodpecker-relay**
  - `pnpm --filter @ecf/woodpecker typecheck && pnpm --filter @ecf/relay-npm typecheck && pnpm --filter @ecf/relay-pypi typecheck && pnpm --filter @ecf/contracts typecheck && pnpm --filter @ecf/control-plane typecheck`
  - `node node_modules/vitest/vitest.mjs run packages/woodpecker/test/…` (http deadline, scaler mutation-retry/reconciliation, bootstrap env injection) + `packages/relay-npm/test/`, `packages/relay-pypi/test/` policy suites (fallback reaches only the configured authority origin, serves only after verified integrity, refuses mismatch/untrusted, never healthy-caches an outage) + `packages/contracts/test/woodpecker-bootstrap.test.ts` + `packages/control-plane/test/woodpecker.test.ts` (shared env grammar + elastic candidate ambiguity). Fake servers/fixtures only; no real Woodpecker/registry network in tests.
- **T06 storage-read-bounds**
  - `pnpm --filter @ecf/storage typecheck && pnpm --filter @ecf/admin typecheck && pnpm --filter @ecf/control-plane typecheck`
  - `node node_modules/vitest/vitest.mjs run packages/storage/test/cache*.test.ts packages/storage/test/oss*.test.ts packages/admin/test/local-reports.test.ts packages/admin/test/local-storage.test.ts packages/admin/test/read-operations.test.ts packages/admin/test/read-workloads.test.ts packages/admin/test/console-workload-create.test.ts packages/control-plane/test/api.test.ts` + new tenant-scope eviction, bounded/incremental log reads through `cp-client`, CP/Store `listLogs` LIMIT and TTL-bound regressions.
- **T07 ssh-s3-composition**
  - `pnpm --filter @ecf/cli typecheck && pnpm --filter @ecf/control-plane typecheck`
  - `node node_modules/vitest/vitest.mjs run packages/cli/test/v06-ssh-peer-bound-admission.test.ts packages/cli/test/v06-ssh-gateway-ipc.test.ts packages/cli/test/v06-ssh-gateway-systemd.test.ts packages/cli/test/v06-ssh-gateway-sshd-profile.test.ts packages/cli/test/v06-ssh-session-fencing.test.ts packages/cli/test/v06-ssh-startup-reconcile.test.ts packages/cli/test/v06-ssh-systemd-operator.test.ts packages/cli/test/v06-ssh-peer-credentials-linux.test.ts packages/cli/test/v06-ssh-authorized-keys.test.ts packages/cli/test/v06-ssh-authorized-keys-command.test.ts packages/cli/test/v06-ssh-trusted-composition.test.ts packages/cli/test/compose.test.ts` + CP `v06-ssh-*` suites + new composition regression proving revoke callback → startup reconcile → sweep → watchdog run through the production serve/compose path. `v06-ssh-peer-credentials-linux.test.ts` and other Linux-only suites belong to the Linux profile. Real systemd tuple: **NOT_RUN/BLOCKED only**; no public exposure test may open one.
- **T08 worker-execution**
  - `pnpm --filter @ecf/node-agent typecheck && pnpm --filter @ecf/network typecheck`
  - `node node_modules/vitest/vitest.mjs run packages/node-agent/test/runner.test.ts packages/node-agent/test/environment-runner.test.ts packages/node-agent/test/reaper.test.ts packages/node-agent/test/runner-gate.test.ts packages/node-agent/test/main-wiring.test.ts` + supervisor/artifact-bounds/docker-scope regressions + watchdog decoupling tests (SIGKILL the agent process; independently observe the watchdog survive, detect stale heartbeat and complete a verified cut; monitor-function failure simulation is additional evidence only) + `packages/network/test/` watchdog suites; env-gated real-tuple suites (`environment-runner.real-tuple.test.ts`, `oci-gated-runtime.real-tuple.test.ts`) run only in a profile that actually satisfies their env gates, recorded as actually enabled, otherwise NOT_RUN. Linux-only coverage (e.g. `checkpoint-restore-linux.test.ts`) stays fully in the Linux profile — never deleted, never hidden behind meaningless Windows-side skips.
- **T09 admin-structure**
  - `pnpm --filter @ecf/admin typecheck`
  - full admin suite via the workspace runner (`admin.test.ts`, `read-context/read-operations/read-overview/read-workloads.test.ts`, `console-nav.test.ts`, `ui-*.test.ts` smoke subset) + route-inventory identity test (same verb/URL/status/escaping matrix pre/post).
- **T10 store-structure**
  - `pnpm --filter @ecf/control-plane typecheck`
  - `node node_modules/vitest/vitest.mjs run packages/control-plane/test/store.test.ts packages/control-plane/test/store-single-active.test.ts packages/control-plane/test/store-enforcement.test.ts packages/control-plane/test/store-breakglass.test.ts packages/control-plane/test/store-extraction-identity.test.ts packages/control-plane/test/environment-store.test.ts` (file-backed suites with `RUNX_ENV002_FILE_SQLITE=1` where declared). Known load-sensitivity: `store-single-active` may flake under full-parallel local load — isolated rerun + full rerun, disclosed; validators do not patch product source. Linux nonroot is the authoritative posture for the READONLY/permission leg (known Windows/root posture difference recorded in PROJECT_OVERRIDES).
- **T11 runtime-structure**
  - `pnpm --filter @ecf/storage typecheck && pnpm --filter @ecf/network typecheck && pnpm --filter @ecf/control-plane typecheck`
  - targeted reuse-store, gate-runtime suites + `node node_modules/vitest/vitest.mjs run packages/control-plane/test/environment-agent-registry.test.ts packages/control-plane/test/reuse-catalog.test.ts` (and reuse-composition/reuse-telemetry as touched) + new module-cycle guard test asserting **both known cycles** stay eliminated (acyclic dependency graph) + T04/T10 merged suites still green on T11's HEAD.
- **T12 quality-ci-docs**
  - root `pnpm typecheck`; root default test profile (post-T12 definition: includes quality scripts + restricted launcher tests) on Windows; planted-deep-import guard negative (guard sweeps **all `packages/*/src`**); docs-link/command sanity; CI yaml structural check. **Platform matching is explicit:** the Linux profile runs restricted launcher and every Linux-only suite fully (never deleted, never reduced to hidden skips); the Windows profile runs exactly the Windows-matching set with visible platform gates — a Windows-side skip must be declared platform gating, not a silent omission. Full Linux profile execution and integrated-SHA regression = controller-owned integration/closure, not a T12 sibling gate.

## 4. Final integrated verification layering (controller-owned)

Two-layer final gate on the last integrated candidate SHA. **Each layer names its platform and runs exactly the suites that match it; no required suite is deleted, and any platform-gated skip is explicit and visible in the profile definition:**

1. **Windows development profile** (this host): Node ≥24 (24.21.0), pnpm 10.15.1, frozen-lockfile install; `pnpm -r typecheck`; the Windows-matching deterministic test profile (post-T12: quality scripts, restricted launcher tests where they are platform-safe, POSIX-only fixtures behind explicit platform gates). This layer proves the deterministic suite on the development platform; it is **not** a substitute for the Linux layer and must not hide Linux-only coverage.
2. **Linux nonroot profile** (authoritative for POSIX-intrinsic behavior): clean checkout/worktree, exact SHA, Node 24.21.0/pnpm 10.15.1 (`corepack`), uid ≠ 0 (permission/READONLY legs are meaningful only nonroot), `pnpm install --frozen-lockfile`, `pnpm -r typecheck`, the **full** deterministic profile including restricted launcher tests, every Linux-only suite, and file-backed SQLite legs (`RUNX_ENV002_FILE_SQLITE=1` where declared). Where CI executes this profile, CI is the executor, not the authority; alternate-executor substitution requires the full equivalence record (exact SHA, clean checkout, same check set, toolchain identity, actual results).

Real-environment dispositions at closure: real cloud (Aliyun/Tencent), privileged systemd/live sessions, public ingress/SSH exposure, multi-host NFS/host-route and production deployment gates are each recorded PASS/FAIL only on actual authorized execution; otherwise NOT_RUN or BLOCKED with the concrete blocker. They are never default-skipped and never inferred from local containers or unit tests.

## 5. Evidence reuse and drift

- Old-SHA evidence (v0.6.1 review PRs #535–#539 and any prior runs) is historical input; it never transfers as new-SHA PASS.
- Between DAG waves, concern-targeted evidence MAY survive a base advance only via an explicit validation-impact decision (validated_head_sha, base delta, write-set comparison, merge-result identity, `validation_impact=none` basis, attribution); otherwise rerun affected gates.
- A deterministic FAIL stays recorded; a later PASS after a real code/environment change is a new evidence record, not an erasure.

## 6. Honest reporting floor

Every pack closes by stating, per gate: state (PASS/FAIL/BLOCKED/NOT_RUN/NOT_APPLICABLE), tested SHA, platform/toolchain tuple, command, exit code. Version completion (SCOPE §4) and RELEASE qualification remain separate controller/release-authority decisions; source completion is never advertised as production qualification.
