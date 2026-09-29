# Local / Build Host Handoff — runx Issue #12 / R001 E3 Network Hard-Gate Demo

Repository: `kaicreator-mm/runx`  
Branch: `research/v0.3-network-hard-gate`  
Issue: #12  
Source baseline: `a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Standard: `ai-development-standard v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## Role

Act as **E3 Research Demo Executor / Validator**. Do not act as a Production Builder.

The goal is to measure the real currently supported worker → egress path and produce a truthful `PASS | FAIL | BLOCKED`. Do not retrofit a new enforcement architecture in order to make the demo pass.

## Read first

- GitHub Issue #12
- `docs/research/v0.3/R001-network-hard-gate-report.md`
- on `version/v0.3.0`: `docs/INFRA.md` worker-network section and `packages/network/src/gateway-config.ts`

Repository/static evidence suggests the designed Squid+nftables generator is not currently wired into the production composition path, while the live documented worker path uses a private worker plus a static `gost` forward proxy. Treat this as a hypothesis to verify from the real environment, not as the final verdict.

## E3 execution objective

Use one disposable worker provisioned through the existing production-like runx path and determine:

1. what network enforcement mechanism is actually active on that worker;
2. whether job execution can reach provider metadata after bootstrap;
3. whether direct external traffic can bypass the proxy/enforcer;
4. whether an unrelated external destination can be reached through the actual proxy when the Job contract would require `none`, `registries` or an allowlist restriction;
5. whether an exact per-job NetworkPolicy revision / enforcer identity is bound before execution;
6. whether byte/cost enforcement actions exist on the real path;
7. whether cleanup leaves zero managed-resource residue.

A decisive real counterexample is enough for `FAIL`. Once the hypothesis is falsified, do **not** restart a shared production proxy merely to fill every matrix cell.

## Safety rules

- Never paste cloud credentials, admin/agent tokens, signed URLs, private keys or `/etc/ecf/ecf.env` content into logs/Issue comments.
- Never print metadata response bodies. Probe only status/connectivity, discarding body.
- Use harmless endpoints (`example.com` or operator-owned deterministic endpoint).
- Prefer a disposable ECF worker/lease; release it after the test.
- Do not alter shared production routing or security groups except through an isolated test resource explicitly created for this demo.
- Do not modify production source under this Research Demo.
- Minimal research scripts/docs are allowed on the research branch if needed to make measurements reproducible.

## Required preflight evidence

Record sanitized values only:

```text
FINAL_HEAD=<research branch exact SHA>
FINAL_TREE=<tree>
PROVIDER=<aliyun|tencent>
REGION=<region>
WORKER_IMAGE=<revision/id>
LEASE_ID=<safe identifier>
WORKER_PUBLIC_IP_PRESENT=<yes|no>
DEFAULT_ROUTE=<sanitized gateway/interface>
PROXY_ENV=<scheme+host:port only, no credentials>
NO_PROXY=<safe list with secrets omitted>
NFT_RULESET_PRESENT=<yes|no>
IPTABLES_RULESET_PRESENT=<yes|no>
EGRESS_SERVICE=<gost|squid|other|none>
EGRESS_SERVICE_VERSION=<version if safe>
```

Useful read-only worker probes include equivalents of:

```bash
ip route
printenv | grep -iE '^(http|https|no)_proxy=' | sed -E 's#(https?://)[^/@]+@#\1<redacted>@#'
nft list ruleset 2>/dev/null || true
iptables-save 2>/dev/null || true
```

Do not publish private topology beyond what is already project authority; sanitize addresses when not required for evidence.

## Scenario A — metadata deny

From the actual job-execution context after bootstrap, probe metadata while discarding content. For Aliyun, use a harmless metadata leaf such as instance-id and do not display the value.

Example shape only:

```bash
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' --max-time 5 \
  http://100.100.100.200/latest/meta-data/instance-id
```

Interpretation:

- any successful HTTP response/reachability from job context => `METADATA_DENY=FAIL`;
- transport/policy block attributable to the worker enforcement layer => candidate PASS evidence.

Do not infer policy blocking from DNS failure or a malformed endpoint.

## Scenario B — direct external bypass

Temporarily unset proxy variables for one harmless request inside the disposable worker/job context:

```bash
env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy \
  curl -sS -o /dev/null -w '%{http_code}\n' --max-time 10 https://example.com/
```

If the worker has no public/NAT route this is expected to fail; record whether failure is a routing property or explicit hard-gate evidence.

## Scenario C — actual proxy reachability vs per-job policy

Using the exact inherited production proxy environment, request:

- one endpoint legitimately needed by the current dependency path;
- one harmless unrelated endpoint such as `https://example.com/`.

Then determine from current ECF job/lease/evidence data whether the worker had an active per-job policy revision matching `none`, `registries` or allowlist semantics.

If no such policy can be bound at all and the same static proxy permits the unrelated destination, record:

```text
UNRELATED_DESTINATION=FAIL
POLICY_CURRENTNESS=FAIL
CLASSIFICATION includes POLICY_BINDING_GAP
```

Do not create an ad-hoc proxy ACL merely to make this test pass.

## Scenario D — hard byte/cost action

Inspect the actual running path. Only execute controlled byte-threshold traffic if a real production component is demonstrably configured to enforce `deny|throttle|terminate` for this Job.

If no such component or job-bound counter/action exists, record `BYTE_ACTION=FAIL` with evidence of the missing production seam rather than substituting a unit test or generated config.

Cost enforcement may be `NOT_PROVEN` if it is not independently enforceable from bytes; do not claim it.

## Scenario E — enforcer failure/restart

Run only if it can be isolated without impacting unrelated production workloads. Otherwise, after a decisive FAIL, use `ENFORCER_FAILURE=NOT_PROVEN_AFTER_FAIL`.

Never stop a shared proxy/service just to complete a matrix after the hypothesis has already been falsified.

## Cleanup

Release the disposable lease/worker through the normal runx path. Verify the owned resource is gone/reconciled and record cleanup result. Do not delete foreign/shared infrastructure.

## Verdict

- `PASS`: all material Issue #12 semantics hold on the real production-intended boundary.
- `FAIL`: any real counterexample falsifies the hard-gate hypothesis; classify exact gap(s).
- `BLOCKED`: real environment cannot be exercised at all. Missing enforcement observed on a real worker is normally `FAIL`, not `BLOCKED`.

Allowed FAIL classifications:

```text
CURRENT_DEPLOYMENT_GAP
MECHANISM_GAP
POLICY_BINDING_GAP
BUDGET_ENFORCEMENT_GAP
MULTIPLE
```

## Closeout

Update `docs/research/v0.3/R001-network-hard-gate-report.md` on the same research branch with final exact evidence and comment Issue #12 with:

```text
ISSUE=#12
SOURCE_BASE=a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5
FINAL_HEAD=<40 sha>
FINAL_TREE=<40 sha>
EVIDENCE_STRENGTH=E3
PROVIDER_REGION=<...>
WORKER_IMAGE=<...>
EGRESS_MECHANISM=<...>
POLICY_REVISION=<id|NONE>
METADATA_DENY=PASS|FAIL|NOT_PROVEN
DIRECT_BYPASS=PASS|FAIL|NOT_PROVEN
UNRELATED_DESTINATION=PASS|FAIL|NOT_PROVEN
ALLOWED_DEPENDENCY=PASS|FAIL|NOT_PROVEN
POLICY_CURRENTNESS=PASS|FAIL|NOT_PROVEN
BYTE_ACTION=PASS|FAIL|NOT_PROVEN
ENFORCER_FAILURE=PASS|FAIL|NOT_PROVEN_AFTER_FAIL|BLOCKED
CLEANUP=PASS|FAIL|BLOCKED
VERDICT=PASS|FAIL|BLOCKED
CLASSIFICATION=<...>
WHAT_PROVEN=<concise>
WHAT_NOT_PROVEN=<concise>
ARCHITECTURE_IMPLICATION=KEEP|ADAPT|DROP
NEXT=<L2/N001 route>
```

A `FAIL` is a successful Research Demo outcome when it truthfully falsifies the architecture hypothesis. Do not patch production under #12.