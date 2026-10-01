# N002 production F1 — build record (local builder, 2026-10-01)

STATUS: **BUILT_AWAITING_FRESH_INDEPENDENT_REVIEW** (builder does not
self-review, does not merge, does not push; Controller owns CAS merge + the
E3 dispatch).

## What was built (one concern per commit, branch task/v0.3-N002-F1-production)

| commit | concern |
| --- | --- |
| `37bdc54` | F3-proven job-gate core carried VERBATIM onto the F1 base (deviation D1: the core was not at `e4e376c`; byte-identical to proven tip `e171ce7`, blob `4dcf9f30…`) |
| `21ac2f4` | `GateRuntime` production orchestrator: install (netns DARK → ruleset → veth/resolver, cost precondition FIRST) → EXACT-readback verify (chain attachment + ordered tokens, fresh heartbeat, proxy/DNS probes) → `evaluateAdmission` with FRESH evidence → monitor (counters, exactly-once per-(endpoint,direction) budget actions, fail-closed on read failure) → verified teardown/fail-close (+ independent watchdog module) |
| `acb6d6f` | runner integration: `executeOne` cannot reach Running without installed+verified+admitted; confined launch (`ip netns exec` prefix) on the process backend; container backends REFUSE rather than spawn ungated; monitor loop (terminate/failed-closed → abort); verified teardown BEFORE terminal + finally safety net; `main.ts` constructs the boundary MANDATORILY |
| `eea3425` | CP: `enforcement_bindings` through the D003 store (write-ahead intent, drift-conflict, ≤1 live gate per job via partial unique index, CAS transitions), deterministic gate intent on assignment delivery (agent compile reproduces the persisted policy_revision — proven by test), Running→ready / refusal→failed / terminal→stale, lease release sweeps live bindings |
| `74132f9` | real-kernel finding: readiness proxy probe runs node (dash/busybox `sh` lack `/dev/tcp`) — found BY the F1-I1 smoke, no verifier semantics touched |
| `902911d` | fake kernel routes the node probe (test-only) |

## Test-matrix coverage (deterministic gates all exit 0 at HEAD `902911d`)

- **F1-U1** compile determinism + revision identity on production topology
  inputs — `job-gate.test.ts` (extended) + `gate-runtime.test.ts`.
- **F1-U2** wrapper refusal paths fail-closed BEFORE any process spawn
  (no-intent, unsupported hard cost with ZERO node resources, install
  failures with verified destroy, live-readback drift, admission-boundary
  tamper, stale heartbeat, unproven resolver, unreachable proxy) —
  `gate-runtime.test.ts`.
- **F1-U3** runner integration (refuse→Failed no-spawn; confined launch;
  verified teardown ordering; unverified teardown fails the job; abort +
  budget-terminate + failed-closed monitor aborts; container-backend
  refusal; intent mapping) — `runner-gate.test.ts`.
- **F1-U4/X6** binding persistence, CAS, ≤1-live-index, drift conflicts,
  file-backed restart recovery, lease-release sweep, agent-side compile
  parity with the persisted revision — `store-enforcement.test.ts`,
  `gateway-gate.test.ts`.
- **F1-U5** budget/rate-cap semantics mirror F3 (per-endpoint cardinality,
  exactly-once, throttle rate tokens with burst, rate-cap-before-
  proxy/established ordering, P1-4 counter-read failure) — `gate-runtime.test.ts`.
- **F1-U6** #97/reserved-env invariants: full workspace suite green
  (988/988, was 848 at base) — no reserved-env seam touched.
- **F1-I1** real-kernel integration (TEST-NET class, honestly NOT real
  Aliyun): disposable WSL2 Ubuntu kernel, root, nftables — 15/15 PASS
  (`raw/60-f1i1-realkernel.log`, driver `f1i1-smoke.mjs`): deterministic
  compile; install order; EXACT readback + probes → ADMIT; confinement
  (only lo+veth); metadata DROPPED with packet-counter evidence; direct IP
  DROPPED; scoped proxy ALLOWED + byte-metered; re-hook tamper DETECTED by
  the unmodified verifier; stale heartbeat → watchdog VERIFIED cut → job
  loses its only path; verified teardown.
- **F1-E3** real Aliyun: NOT performed, NOT claimed — mandatory successor
  gate owned downstream (constraint 5).

## Failure-matrix mapping

F1-X1/X2/X3/X5 covered by F1-U2/U3 tests above (each refusal leaves verified
darkness and the binding failed); F1-X4 by F1-U5 + monitor abort wiring;
F1-X6 by F1-U4 (restart recovery, no orphan enforcement, lease sweep);
F1-X7 by watchdog tests + the real-kernel verified cut; F1-X8 by untouched
#97 suites staying green (full run).

## Honest limits

- Windows build host: unit-level netns proof is a scripted faithful-kernel
  fake; real-kernel proof is the WSL2 TEST-NET smoke (constraint-5 real
  Aliyun E3 outstanding).
- Watchdog process supervision (OpenRC units) is the I001 image seam — the
  module + loop are provided and tested; daemonization is consumed
  downstream, not proven here.
- Container-backend netns join is NOT implemented; gated runner refuses
  container backends before spawn (fail-closed, disclosed).
- DNS readiness requires a deployment-configured probe (an unproven resolver
  refuses — fail-closed by direction); `dig` presence on the worker image is
  an I001 image concern; absence fails closed.
- PR PASS is not Release PASS; no release/INT001/VAL001 claims.

Evidence: `verify/v0.3-n002/evidence/f1-run-20261001T081006Z-win/`
(identity.md, commands.tsv, SHA256SUMS [21 artifacts, verified], raw/).
