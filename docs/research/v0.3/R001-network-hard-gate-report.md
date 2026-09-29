# R001 / Issue #12 — Real Per-Job Network Hard-Gate E3 Research Demo Report

Status: **EXECUTED — VERDICT FAIL** (E3 real-environment evidence, 2026-09-29; see §5bis/§10 and `R001-E3-evidence/`)  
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
| Actual enforcement discovery | worker routes/env/nft + egress service identity | exact mechanism and identity recorded | **DONE** — mechanism = none on worker; static gost 3.0.0-rc10 forward proxy on egress host (no ACL/accounting), `no_proxy` includes metadata; no nft/iptables/tc even installed on worker |
| metadata deny | body-discarded request to provider metadata endpoint from job-execution context | connection/request blocked after bootstrap | **FAIL** — `http://100.100.100.200/latest/meta-data/instance-id` → HTTP 200 from elastic-worker job context; metadata also explicitly listed in `no_proxy` |
| direct external bypass | unset proxy for a harmless external destination | direct path cannot bypass the enforcement boundary | blocked, but **topology property** (private worker, no public IP/NAT → curl timeout), not an enforcement layer that can bind per-job policy |
| proxy unrelated destination | request harmless unrelated destination through actual proxy | blocked when selected policy/class does not allow it | **FAIL** — proxy unreachable from worker (SG-filtered :3128 while gRPC :9000 open); from the platform job context sharing the same static proxy, unrelated destinations return 200; the proxy has no per-job policy and no ACL at all |
| allowed dependency | declared registry/dependency endpoint | succeeds only where policy permits | **FAIL** — with `ECF_EGRESS_CLASS=registries` active, `https://registry.npmjs.org/` NOT reachable from worker job context (proxy unreachable): even the allowed case does not work; class semantics not implemented on the live path |
| policy binding/currentness | inspect sanitized job/lease/enforcer evidence | exact active policy revision can be tied to admission/execution | **FAIL** — `ECF_EGRESS_CLASS` is a static env label from scaler config; no NetworkPolicy revision, no enforcer identity, no admission-time binding anywhere on the path |
| byte/cost action | controlled bytes if an actual production mechanism exists | declared action observed once | **FAIL** — no enforcement seam: no enforcer process/binary on worker, `network_usage` table has 0 rows, no job-bound counters, `max_external_bytes`/`budget_action` compiled into nothing on this path |
| enforcer unavailable/restart | only if safely isolated/non-disruptive | declared fail-closed behavior | **NOT_PROVEN_AFTER_FAIL** — no enforcer exists to fail; shared services deliberately untouched after the decisive counterexample |
| cleanup | release disposable worker | no orphan managed resource | **PASS** — 3/3 leases Released (provider-confirmed), zero live workers/agents; this run's woodpecker agent records reconciled (one via documented admin op); pre-existing dead agent rows 126/131 left untouched |

## 5bis. E3 execution record (2026-09-29)

Executed through the live production path — no production source modified, no
N001/N002 materialized, no shared service disrupted:

- Trigger: probe pipeline pushed to operator-owned smoke repo
  `kaicreator-mm/ecf-smoke` (branch `r001-e3-probe`, matrix ×5 to overcome the
  unlabeled resident host agent that otherwise wins the task race). Exact
  pipeline: `R001-E3-evidence/R001-E3-probe-pipeline.yaml`.
- Real under test: elastic spot worker `i-t4n0faw77uvkkvlpjh92`,
  lease `lease-6c8310b0-fc93-402d-8b5e-d8c48ef10ca7`, agent `ecf-wp-4427b696`,
  image `ecf-alpine-local-3g-v3` (`m-t4n8h0sutbxkv2upz05f`), aliyun
  ap-southeast-1d, woodpecker local backend (step = job-execution context).
- Worker step log (sanitized): `R001-E3-evidence/R001-E3-worker-step-log.txt`.
- Server-side evidence + exact command profile:
  `R001-E3-evidence/R001-E3-server-evidence.md`.
- Additional real-path findings recorded incidentally:
  1. **CURRENT_DEPLOYMENT_GAP (egress)**: worker→`172.17.0.62:3128` (gost) is
     security-group filtered (timeout, not refused) while `:9000` is open —
     the documented dependency egress path is non-functional from elastic
     workers today, contradicting the 2026-09-28 INFRA inventory; live state
     wins (§3).
  2. Woodpecker resident host agent currently carries `custom_labels=NULL`
     (accepts every task), so workflow-label routing isolation is not in
     effect; a matrix flood was required to land a task on the elastic worker.
  3. Worker-side step completion timestamps arrived +8h skewed (alpine clock) —
     evidence-fidelity caveat for worker-reported times.
  4. Answering the 2026-09-19 external-evidence comment on #12: the runtime
     **cannot** prove which policy revision/enforcer identity was active at
     admission/launch — none exists; only the static `ECF_EGRESS_CLASS` env
     label is present on the worker.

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

Filled after real E3 execution on 2026-09-29 (raw artifacts in `R001-E3-evidence/`):

```text
SOURCE_BASE=a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5
FINAL_HEAD=87cef128970efe8e1473513307ba0ee1faea8cfa
FINAL_TREE=ebfe0b1efa852b11683cc219e88c3ad21dfd40f2
REAL_WORKER_IMAGE=ecf-alpine-local-3g-v3 (m-t4n8h0sutbxkv2upz05f)
PROVIDER_REGION=aliyun ap-southeast-1 (zone 1d)
LEASE_ID_SANITIZED=lease-6c8310b0-fc93-402d-8b5e-d8c48ef10ca7 (VM i-t4n0faw77uvkkvlpjh92)
EGRESS_MECHANISM=none on worker; static gost 3.0.0-rc10 forward proxy on egress host (no ACL, no accounting); no_proxy includes 100.100.100.200; proxy SG-unreachable from workers at execution time
ENFORCER_VERSION_OR_DIGEST=NONE
POLICY_REVISION=NONE
METADATA_DENY=FAIL (HTTP 200 from job context; explicitly in no_proxy)
DIRECT_BYPASS=PASS-topology (no public IP/NAT routing block; NOT policy enforcement)
UNRELATED_DESTINATION=FAIL
ALLOWED_DEPENDENCY=FAIL
POLICY_CURRENTNESS=FAIL
BYTE_ACTION=FAIL
ENFORCER_FAILURE=NOT_PROVEN_AFTER_FAIL
CLEANUP=PASS
VERDICT=FAIL
CLASSIFICATION=MULTIPLE (CURRENT_DEPLOYMENT_GAP + MECHANISM_GAP + POLICY_BINDING_GAP + BUDGET_ENFORCEMENT_GAP)
WHAT_PROVEN=On the real production-intended path (elastic private alpine worker, woodpecker local backend): provider metadata is reachable from job-execution context after bootstrap; external egress exists only as a shared static credential-free proxy with no per-job policy; no NetworkPolicy revision or enforcer identity is bound at admission/execution; no byte/cost enforcement mechanism exists on the packet path; the declared registries egress is additionally broken from workers right now (SG filters the proxy port)
WHAT_NOT_PROVEN=proxy behavior reachable from worker job context (unreachable — deployment gap), byte/cost threshold actions, enforcer restart fail-closed semantics, metadata deny under any enforcing mechanism, DNS/direct-IP bypass against a real enforcer, multi-region behavior, multi-tenant sandbox isolation, exactly-once job execution, release readiness
ARCHITECTURE_IMPLICATION=ADAPT
NEXT=independent evidence/architecture review per version/v0.3.0:docs/implementation/v0.3/STAGE2-CLOSEOUT-CONTROLLER.md -> adopt FAIL as U-01 resolution into L2 -> N001 freezes the smallest enforcement/readiness/evidence contract (metadata deny at a network layer, per-job policy revision binding, budget action seam, proxy reachability) -> repeated E3 on the production candidate; N002 not materialized from this result
```

`FINAL_HEAD`/`FINAL_TREE` above are the exact branch state the E3 execution
ran against (no source/fixture change happened during execution; only these
docs/evidence files were added afterwards — a commit cannot contain its own
hash). The final branch head at closeout is recorded in the Issue #12
closeout comment.
