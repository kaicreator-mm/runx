# N001 Network Enforcement / Readiness / Evidence Contract — v0.3

Status: **CANDIDATE / REQUIRES FRESH INDEPENDENT REVIEW**  
Task: `N001`  
Architecture authority: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md`  
L3: `docs/implementation/v0.3/l3/N001_network-contract.md`

## 1. Scope

This contract freezes the minimum v0.3 semantics required to repair the R001/U-01 `CURRENT_DEPLOYMENT_AND_MECHANISM_GAP`.

It defines **what must be enforced and evidenced**, not which technology implements it. It does not select eBPF, Squid, nftables, gost or another gateway mechanism.

It does not add hostile multi-tenant isolation, public workers, persistent workspaces or exactly-once execution semantics.

## 2. Existing public semantics retained

The following existing `packages/contracts/src/network.ts` semantics remain authoritative unless this contract adds stricter readiness/evidence requirements:

- egress classes: `none`, `internal`, `registries`, `allowlist`, `internet`;
- budget actions: `deny`, `throttle`, `terminate`;
- `METADATA_ENDPOINTS` are non-overridable deny targets;
- `NetworkSpec` remains the job-facing request;
- `EgressPolicy` remains the compiled policy content model;
- byte/cost budget evaluation is a hard policy decision, not a scheduler score.

## 3. Required immutable policy identity

Each admitted job network policy MUST have an immutable `policy_revision`.

`policy_revision` MUST identify the complete effective enforcement policy, including all inputs that affect allow/deny/budget behavior. A mutable class label alone is insufficient.

For a given execution admission, the Control Plane MUST be able to identify the exact revision intended for that `job_id / lease_id / epoch` tuple.

## 4. Enforcement binding

Before runtime/job execution is admitted, the system MUST establish a `NetworkEnforcementBinding` equivalent to:

```text
job_id
lease_id
epoch
policy_revision
enforcer_id
enforcer_revision
bound_at
status
```

Allowed status semantics MUST distinguish at least:

```text
installing
ready
stale
unavailable
failed
```

Equivalent schemas/names are allowed; equivalent identity/currentness information is not optional.

A binding is usable only when:

1. the binding job/lease/epoch matches the execution being admitted;
2. the installed policy revision exactly matches the intended revision;
3. the enforcer identity/revision is known;
4. the enforcer reports/verifies a current `ready` state;
5. the binding is not stale due to lease/epoch/job turnover.

## 5. Admission / readiness ordering

The required order is:

```text
resolve NetworkSpec
-> produce immutable policy_revision
-> install/bind policy at the real packet enforcement boundary
-> verify exact policy_revision + enforcer identity/currentness
-> enforcement status READY
-> Runtime READY / assignment execution may begin
```

Runtime/job execution MUST NOT become READY when the enforcement binding is missing, unknown, stale, unavailable or failed.

This is a fail-closed admission rule.

## 6. Packet-boundary enforcement invariants

### 6.1 Metadata

Every address in the authoritative metadata deny set MUST be blocked regardless of egress class, allowlist contents, proxy configuration or internal CIDR configuration.

Metadata response bodies MUST never be used as validation evidence.

### 6.2 Egress classes

The real packet path MUST implement the declared class, not merely compile/classify it:

- `none`: no external egress;
- `internal`: only declared platform/provider-internal destinations;
- `registries`: internal plus declared registry/dependency sources;
- `allowlist`: registry/internal baseline plus explicit allowlist, subject to global deny rules;
- `internet`: broad external egress only with all mandatory deny/rate/budget controls that the frozen NetworkSpec requires.

Direct-IP and DNS-resolved traffic MUST NOT bypass these semantics.

### 6.3 Enforcement availability

Loss/unavailability of the required enforcement component MUST NOT create an unrestricted path.

For new admission: fail closed.

For an already-running execution: N002 MUST implement and document one deterministic fail-safe outcome consistent with this contract (for example block egress or interrupt execution). Silent fail-open is forbidden.

### 6.4 Stale binding

A binding from an old lease/epoch/job context MUST NOT authorize traffic for a successor context.

## 7. Budget semantics

### 7.1 Byte threshold

If `max_external_bytes` is set, the production mechanism MUST use sufficiently current packet/enforcer-path accounting to enforce the configured `budget_action` at the declared threshold semantics.

A later `/proc/net/dev` sample or post-hoc report alone is insufficient to claim hard byte enforcement.

### 7.2 Cost threshold

`max_external_cost` remains a hard policy requirement. v0.3 MUST NOT silently downgrade it to accounting-only or post-observation semantics.

For any `policy_revision` containing `max_external_cost`:

- Runtime/job execution MAY become READY only if the system has a decision-grade, current capability that can enforce the configured cost threshold and `budget_action` with bounded/current data for that exact policy/binding;
- the capability identity/revision/currentness MUST be represented in the policy/enforcement evidence sufficiently to prove that the hard-cost requirement was actually enforceable for the admitted execution;
- if no such proven/current hard-cost enforcement capability exists, that policy is **unsupported for runtime admission** and execution MUST fail closed before Runtime READY;
- post-hoc accounting or observation MAY still be emitted as evidence, but MUST NOT satisfy `max_external_cost` and MUST NOT authorize execution.

N002 may choose the implementation mechanism for a hard-cost capability, but it has no authority to choose a weaker fallback semantic.

The product and release evidence MUST distinguish `hard-cost-capability-present` from `hard-cost-policy-unsupported`; it MUST NOT claim real-time hard cost enforcement when the capability is absent.

## 8. Enforcement evidence

The production evidence path MUST distinguish:

1. intended policy;
2. installed/current enforcement binding;
3. observed enforcement/action.

An enforcement evidence record MUST bind at least:

```text
job_id
lease_id
epoch
policy_revision
enforcer_id
enforcer_revision
enforcement_ready_at
observed destination/category or sanitized destination identity
allow|deny
relevant byte counters when applicable
budget_action when applicable
action_count when destructive action is applicable
timestamp
```

When `max_external_cost` is present, evidence MUST additionally distinguish whether a current hard-cost enforcement capability was present for that admission; absence of that capability requires fail-closed admission evidence rather than a runtime execution record claiming enforcement.

Evidence MUST NOT contain credentials, bearer tokens, signed URLs, private keys, metadata response bodies or other secrets.

Evidence associated with an identity mismatch MUST be rejected/fail closed rather than attached to another execution.

## 9. Destructive-action idempotency

Retries/reports for the same enforcement-threshold event MUST NOT create duplicate destructive actions (`terminate`, equivalent interrupt, etc.).

N002 MUST define a stable action identity/idempotency seam sufficient to prove this negative case.

This does not imply exactly-once execution generally.

## 10. Adversarial oracle for N002

N002 MUST demonstrate at least:

1. unknown policy revision -> Runtime not READY;
2. stale policy/binding after lease or epoch turnover -> unusable;
3. enforcer unavailable at admission -> fail closed;
4. enforcer unavailable after start -> deterministic non-fail-open behavior;
5. metadata endpoint -> deny in every class;
6. `none` external traffic -> deny;
7. `registries` unrelated external destination -> deny;
8. `allowlist` unlisted destination -> deny;
9. direct-IP attempt cannot bypass domain/category policy;
10. DNS resolution/rebinding cannot bypass deny/current policy;
11. allowed declared dependency path succeeds where required;
12. byte threshold produces the declared single action;
13. `max_external_cost` set while no proven/current hard-cost capability exists -> Runtime not READY; no downgrade to accounting/post-observation execution;
14. if N002 implements a hard-cost capability, the real validation tuple proves threshold/action behavior and binds the capability identity/currentness to the exact policy/enforcement evidence;
15. enforcement/action evidence binds exact job/lease/epoch/policy/enforcer identity;
16. stale/mismatched evidence is rejected;
17. evidence contains no secrets.

A repeated real E3 tuple is required after implementation; unit/generated-config tests cannot substitute for it. If a hard-cost capability is implemented, that repeated real evidence MUST include the applicable cost-threshold case; if it is not implemented, the repeated evidence MUST prove fail-closed admission for a policy containing `max_external_cost`.

## 11. Compatibility and migration

- existing NetworkSpec/egress class API should remain source-compatible unless an independently reviewed change is required;
- existing generated Squid/nftables helpers may be reused by N002 but are not made authoritative by this contract;
- current gost/proxy environment behavior is not grandfathered as equivalent enforcement;
- deployments that cannot establish a valid enforcement binding MUST fail admission rather than silently downgrade;
- rollout requires explicit migration/compatibility handling so partially upgraded workers cannot be mistaken for enforcement-ready workers.

## 12. What is explicitly not frozen

This contract does NOT freeze:

- a concrete enforcement technology;
- a particular gateway process or deployment topology beyond the semantic boundary;
- hostile multi-tenant sandbox isolation;
- all-cloud/all-region proof;
- cross-provider performance/scale;
- a concrete real-time cost-enforcement mechanism when none is implemented; absence of such a mechanism means `max_external_cost` is unsupported for runtime admission and fails closed rather than being downgraded;
- release readiness.

## 13. Freeze condition

N001 becomes FROZEN only after Fresh Independent review of this exact candidate identity returns PASS with no P0/P1 ambiguity. Only then may N002 implementation be READY.