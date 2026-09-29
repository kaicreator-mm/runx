# L3 Implementation Evidence — W001 Woodpecker 3.18 adapter hardening

Status: **PRE-FREEZE / COMPACT REFERENCE PACK READY**  
Task Pack: `docs/implementation/v0.3/task-packs/W001_woodpecker-adapter.md`  
Architecture: ADR-007  
Prepared: 2026-09-29

## 1. Task intent

Harden the existing Woodpecker adapter against the exact Woodpecker 3.18 behavior required by runx while keeping Woodpecker-specific semantics outside Generic Job/Lease core.

This Task is compatibility hardening, not an autoscaler redesign.

## 2. Closest references

### 2.1 Project-local implementation and tests

Core paths:

```text
packages/woodpecker/src/bootstrap.ts
packages/woodpecker/src/client.ts
packages/woodpecker/src/scaler.ts
packages/woodpecker/src/loop.ts
packages/woodpecker/src/ecf-http.ts
packages/woodpecker/test/bootstrap.test.ts
packages/woodpecker/test/client-http.test.ts
packages/woodpecker/test/decision.test.ts
packages/woodpecker/test/tick.test.ts
packages/woodpecker/test/loop.test.ts
packages/woodpecker/test/ecf-http.test.ts
```

Useful existing regression anchors:

- bootstrap image must be digest-pinned;
- rendered agent environment contains Woodpecker server/agent-secret/token/hostname and `WOODPECKER_MAX_WORKFLOWS=1`;
- bootstrap rejects malformed/unpinned images and filters long-lived cloud credentials;
- HTTP client normalizes version-varying queue/agent wire shapes;
- 5xx retry/backoff is bounded;
- timeout and 401/400 fail without inappropriate retry;
- unsupported agent-creation endpoint is an explicit fallback signal rather than an implicit success;
- created server-side agent records can be deleted on rollback/release.

Some current source comments/fixtures still describe earlier Woodpecker 3.x observations (for example `3.8`) and bootstrap tests use an arbitrary older agent-image tag solely to exercise digest pinning. W001 must revalidate assumptions against the target **3.18.x** behavior rather than treating stale comments as authority.

### 2.2 Upstream Woodpecker 3.18 reference

Primary authority: official Woodpecker 3.18.x documentation/source, pinned by the JIT Execution Pack to the exact upstream tag/revision inspected.

Required upstream facts to verify at dispatch time:

- required agent connection environment (`WOODPECKER_SERVER`, agent secret/token form supported by the installed version);
- agent labels/registration wire shape;
- `WOODPECKER_MAX_WORKFLOWS` semantics and default;
- agent create/list/delete API behavior used by runx;
- any PATCH/replace semantics used by the installed deployment/admin API;
- queue-info payload shape used by the scaler;
- upstream autoscaler remains a reference only and does not replace ECF lifecycle authority.

Current project target is Woodpecker **3.18.1**. The exact upstream tag SHA must be recorded in the JIT Execution Pack because this integration is version-sensitive.

License: Woodpecker source is Apache-2.0; documentation has its own documented license. Prefer protocol/behavior adaptation rather than source copying.

## 3. Selected adapter invariants

W001 must keep these boundaries explicit:

```text
Woodpecker queue/agent API
        ↓ version adapter
normalized runx Woodpecker shapes
        ↓ scaler decision
ECF capacity / Lease authority
```

Woodpecker MUST NOT become the authority for ECF provider resource ownership.

The adapter owns version translation; Generic Job, Lease, Provider and retry semantics remain ECF-owned.

### Bootstrap invariants

- agent runtime image is immutable/digest-pinned;
- one ECF-created Woodpecker agent lease runs `max_workflows=1` unless a later frozen contract says otherwise;
- only task/lease-scoped Woodpecker credential enters bootstrap;
- cloud/provider long-lived credentials do not enter user-data/container env;
- shell values are escaped safely;
- bootstrap failure is visible and rollbackable rather than silently producing an unregistered VM.

### API invariants

- normalized queue counts never depend on one historical JSON shape only;
- unauthorized/validation errors are not retried as transient server failures;
- 5xx retry is bounded and observable;
- timeout is not multiplied by hidden retry loops;
- agent record creation failure cannot leave an ECF lease pretending that a usable Woodpecker agent exists;
- if creation fallback to pre-provisioned tokens is supported, token reservation/rollback must be deterministic and leak-free;
- deleting/releasing one ECF agent must not delete unrelated Woodpecker agents.

## 4. Tests to preserve / add

### Preserve and retarget

1. `bootstrap.test.ts`
   - digest pinning;
   - `WOODPECKER_MAX_WORKFLOWS=1`;
   - agent connection env names required by 3.18;
   - no cloud credentials;
   - quote/escape tests.
2. `client-http.test.ts`
   - queue and agent normalization;
   - bounded 5xx retry;
   - no retry on 401/400/timeout;
   - create/list/delete agent behavior;
   - malformed payload fail-closed.
3. scaler/decision/tick tests
   - pending demand -> desired agent count;
   - no double-acquire from repeated tick/timeouts;
   - server-side agent/token rollback on failed ECF acquire;
   - idle/release behavior stays bounded by runx policy.

### Add/update for 3.18

- fixtures captured from a local/test Woodpecker 3.18.1 stack for queue-info and agent API shapes, sanitized of secrets;
- exact environment-name assertion against 3.18.1 agent docs/runtime;
- max-workflows one-job concurrency integration assertion;
- registration success: created agent contacts server and becomes observable;
- unsupported/changed API response fails explicitly rather than being normalized to zero/empty success;
- rollback test proving failed ECF acquire returns any reserved pre-provisioned token and removes any newly created server-side agent record;
- restart/repeated scaler tick does not create duplicate active agent ownership for one ECF lease intent.

## 5. Failure matrix

| Failure | Required behavior |
|---|---|
| Woodpecker 401 | fail unauthorized; no retry storm |
| malformed/unknown 2xx payload | fail adapter validation; do not infer zero demand |
| 5xx | bounded retry/backoff, then explicit error |
| timeout | bounded fail; no hidden duplicate scale action |
| create-agent unsupported | explicit configured fallback only |
| create agent succeeds, ECF acquire fails | delete agent record / return reserved token |
| token reserved, bootstrap fails | token becomes reusable only after ownership rollback is proven |
| duplicate scaler tick | idempotent ECF capacity intent, no duplicate lease/resource |
| agent never contacts server | timeout/orphan path becomes observable and reclaimable |
| version/API drift | adapter test fails; do not silently reinterpret wire shape |

## 6. Do / Don't

### Do

- keep all Woodpecker-specific wire/version quirks under `packages/woodpecker`;
- pin upstream 3.18.1 evidence in the JIT pack;
- use current project tests as primary implementation map;
- add sanitized real-3.18 fixtures where they remove guesswork;
- preserve ECF Lease/Provider authority.

### Don't

- do not replace ECF scaling with Woodpecker's autoscaler;
- do not move Woodpecker labels/queue wire shapes into Generic Job contracts;
- do not update unrelated provider/network semantics;
- do not accept malformed 3.18 responses by defaulting to safe-looking zero values unless the wire contract explicitly permits null/empty;
- do not expose admin/agent secrets in logs/fixtures.

## 7. Acceptance mapping

| W001 acceptance | Evidence |
|---|---|
| 3.18 labels/registration semantics covered | sanitized 3.18 fixtures + client/scaler tests |
| expected env/max-workflows fixed | bootstrap unit + local 3.18 integration |
| API replacement/version semantics explicit | exact upstream ref + focused adapter tests |
| rollback deterministic | create-token/acquire failure tests |
| no credential leakage | bootstrap/fixture/log negative assertions |

## 8. Model / execution routing

- No new architecture decision is expected; this is a compact Reference Pack.
- Preferred Builder: lower-cost/local model, `F1_BOUNDED_IMPLEMENTATION`.
- At READY, JIT Execution Pack must pin the exact Woodpecker 3.18.1 upstream revision, local test-stack command, exact changed paths and current API fixtures.
- Review: `recommended` unless implementation unexpectedly touches credential authority, Generic Job/Lease semantics or another high-risk boundary; such a change routes upward and may require `review:required`.