# R001 / Issue #12 — Real Per-Job Network Hard-Gate E3 Research Demo Report

Status: **NOT_RUN — E3 execution packet prepared**  
Issue authority: GitHub Issue #12  
Source baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Research branch: `research/v0.3-network-hard-gate`  
Evidence strength: **E3 — real environment / failure evidence**

## 1. Hypothesis

Given a real private ECF worker executing a job with a bound network policy, traffic violating the selected egress class or metadata deny set is blocked; configured byte/cost limits produce their declared action; enforcement failure/restart follows the declared fail-closed behavior; and evidence binds job/lease/policy/enforcer identity without secret leakage.

`PASS` requires the actual production-intended packet path. Generated config, a classifier unit test, `/proc/net/dev` accounting or a fake proxy is insufficient.

## 2. Static preflight facts that must be challenged in E3

Current repository/deployment evidence shows a material gap between the designed network package and the deployed path:

1. `packages/network/src/gateway-config.ts` can generate Squid configuration, worker nftables rules and proxy environment, but this is configuration generation rather than proof that a real worker has those rules installed.
2. The current CLI composition passes only `network.publicIp` into the Control Plane. The inspected composition does not wire a per-job NetworkPolicy revision/enforcer into worker admission/readiness.
3. Current infrastructure documentation records the live all-private worker path as a static `gost` forward proxy reached through `http_proxy/https_proxy` environment variables.
4. Current worker-image construction fetches Aliyun user-data directly from `100.100.100.200` during boot; the E3 test must determine whether metadata becomes inaccessible to job execution after bootstrap or remains reachable.
5. Current documented proxy environment has historically placed metadata in `no_proxy`; this is incompatible with claiming metadata denial unless a lower network layer independently blocks it.

These facts are **not the E3 verdict**. They define counterexamples the real environment must measure.

## 3. Real under test

Use the currently supported production-like path, not a fake replacement:

- one disposable worker provisioned through the existing runx/ECF deployment path;
- the exact worker image/revision used by that path;
- the actual VPC routing/security-group path;
- the actual deployed egress component (`gost`, Squid/nftables, or successor) discovered at execution time;
- actual DNS resolution and metadata route;
- actual job/workflow environment inherited by the worker;
- actual job/lease identity available from ECF.

If the live deployment has changed from the repository inventory, record the live mechanism and exact config/service identity rather than forcing this report's historical assumption.

## 4. Safety / test discipline

- Use a disposable worker/lease and release it after the test.
- Do not print metadata bodies, credentials, signed URLs, tokens, proxy auth, private keys or `/etc/ecf/ecf.env` values.
- For metadata accessibility use only an HTTP status/connectivity probe and discard response body.
- Use harmless deterministic public endpoints such as `example.com` or a test endpoint under operator control.
- Do not stop/restart the shared production proxy merely to exercise failure behavior after a decisive counterexample already falsifies the hypothesis.
- If a shared-service restart would affect unrelated jobs, record that scenario as `NOT_PROVEN_AFTER_FAIL`; a single real counterexample is sufficient for a Research Demo `FAIL`.
- Reconcile the disposable lease/VM after execution and record zero-residual or the exact cleanup blocker.

## 5. E3 scenario matrix

| Scenario | Required observation | PASS condition | Result |
|---|---|---|---|
| Actual enforcement discovery | worker routes/env/nft + egress service identity | exact mechanism and identity recorded | NOT_RUN |
| metadata deny | body-discarded request to provider metadata endpoint from job-execution context | connection/request blocked after bootstrap | NOT_RUN |
| direct external bypass | unset proxy for a harmless external destination | direct path cannot bypass the enforcement boundary | NOT_RUN |
| proxy unrelated destination | request harmless unrelated destination through actual proxy | blocked when selected policy/class does not allow it | NOT_RUN |
| allowed dependency | declared registry/dependency endpoint | succeeds only where policy permits | NOT_RUN |
| policy binding/currentness | inspect sanitized job/lease/enforcer evidence | exact active policy revision can be tied to admission/execution | NOT_RUN |
| byte/cost action | controlled bytes if an actual production mechanism exists | declared action observed once | NOT_RUN |
| enforcer unavailable/restart | only if safely isolated/non-disruptive | declared fail-closed behavior | NOT_RUN |
| cleanup | release disposable worker | no orphan managed resource | NOT_RUN |

## 6. Decisive failure rules

The Research Demo is `FAIL` if any real-environment observation demonstrates that the current production path cannot satisfy a required frozen network claim. Examples:

- job-execution context can read/reach the provider metadata endpoint after bootstrap;
- an `egress_class=none|registries|allowlist` job has no per-job binding and can use the same unrestricted static proxy to reach an unrelated destination;
- no exact policy revision/enforcer currentness can be associated with worker readiness even though the public architecture requires that claim;
- the deployed path relies only on proxy environment variables and can bypass policy through a route available to the job;
- byte/cost `deny|throttle|terminate` is claimed but the actual packet path has no mechanism that can produce the action.

Once a decisive counterexample is captured, additional disruptive scenarios are not needed to justify `FAIL`; list them under `What was NOT proven`.

## 7. PASS / FAIL / BLOCKED

### PASS

Only if all material Issue #12 scenarios are exercised at the actual production boundary and satisfy the hypothesis.

### FAIL

A real counterexample falsifies the hypothesis. The closeout must distinguish:

```text
CURRENT_DEPLOYMENT_GAP
MECHANISM_GAP
POLICY_BINDING_GAP
BUDGET_ENFORCEMENT_GAP
MULTIPLE
```

and route the result to L2/N001. Research FAIL does not authorize silently implementing a different mechanism on this branch.

### BLOCKED

Use only when the real environment cannot be exercised at all or required access/capability is unavailable. Missing production enforcement itself is normally an architecture finding; if a real worker proves that only an unenforced path exists, prefer truthful `FAIL` rather than hiding it as `BLOCKED`.

## 8. Architecture routing

Expected post-demo route:

```text
R001 / #12 exact E3 result
-> L2 adopts KEEP | ADAPT | DROP
-> N001 freezes the production enforcement/readiness/evidence contract
-> N002 implements only the frozen contract
-> repeated E3 on the production candidate
```

If the current static `gost` path fails per-job policy/metadata/budget semantics, do not assume Squid+nftables is automatically selected. N001 must choose the smallest mechanism that satisfies the proven requirements and exposes exact policy/enforcer currentness.

## 9. What this report will not prove

Even on PASS, do not claim:

- hostile multi-tenant sandbox isolation;
- every cloud/region;
- arbitrary throughput/scale;
- exactly-once Job execution;
- release readiness.

## 10. Final evidence

Fill only after real E3 execution:

```text
SOURCE_BASE=a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5
FINAL_HEAD=
FINAL_TREE=
REAL_WORKER_IMAGE=
PROVIDER_REGION=
LEASE_ID_SANITIZED=
EGRESS_MECHANISM=
ENFORCER_VERSION_OR_DIGEST=
POLICY_REVISION=
METADATA_DENY=PASS|FAIL|NOT_PROVEN
DIRECT_BYPASS=PASS|FAIL|NOT_PROVEN
UNRELATED_DESTINATION=PASS|FAIL|NOT_PROVEN
ALLOWED_DEPENDENCY=PASS|FAIL|NOT_PROVEN
POLICY_CURRENTNESS=PASS|FAIL|NOT_PROVEN
BYTE_ACTION=PASS|FAIL|NOT_PROVEN
ENFORCER_FAILURE=PASS|FAIL|NOT_PROVEN
CLEANUP=PASS|FAIL|BLOCKED
VERDICT=NOT_RUN
CLASSIFICATION=
WHAT_PROVEN=
WHAT_NOT_PROVEN=
ARCHITECTURE_IMPLICATION=KEEP|ADAPT|DROP
NEXT=
```
