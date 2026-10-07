# L3 Implementation Evidence — N001 Network Enforcement Contract

Status: **READY_FOR_CONTRACT_FORMATION**  
Task: `N001`  
Risk: **CRITICAL / SECURITY + COST BOUNDARY**  
Agent freedom: `F3_ARCHITECTURE_REQUIRED`  
Model routing: **Strong architecture/security model for contract formation**

## 1. Goal

Freeze the minimum production network-enforcement, readiness and evidence contract required by the adopted R001 E3 FAIL. N001 defines WHAT must be true before N002 selects/implements the concrete mechanism.

N001 must not claim the current deployment already satisfies the contract and must not select eBPF/Squid/nftables/gost/service-mesh technology solely from external analogy.

## 2. Tests / executable evidence first

### Project-local E3 authority

- Issue #12 / R001
- source baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`
- final research HEAD: `50e303f6fc1266d3c6b6543108029bf89b73bc2d`
- final tree: `b0c6de296ac97dc4f8569532efc81b4953190ded`
- report: `research/v0.3-network-hard-gate:docs/research/v0.3/R001-network-hard-gate-report.md`
- evidence: `research/v0.3-network-hard-gate:docs/research/v0.3/R001-E3-evidence/`
- Fresh Independent review: #29 comment `5894419772`
- L2 adoption: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md`

Decision-grade counterexamples:

1. Aliyun metadata `100.100.100.200` was reachable with HTTP 200 from the real job execution context; response body was discarded.
2. No per-job policy revision / enforcer identity / admission-currentness tuple existed on the exercised live path.
3. No packet-path byte/cost enforcement seam existed.
4. Shared gost proxy was not per-job ACL/accounting enforcement and was SG-unreachable from the disposable worker.
5. Direct external timeout came from private topology, not a job-specific hard gate.

### Existing repository tests that are useful but NOT E3 proof

- `packages/network/test/policy.test.ts`
- `packages/network/test/classifier.test.ts`
- `packages/network/test/gateway-config.test.ts`
- `packages/network/test/accountant.test.ts`
- `packages/network/test/rate-limit.test.ts`

These establish local compilation/config/accounting behavior only. Do not relabel them as proof of the real worker packet path.

## 3. Contract / interface references

### Existing network contract

`packages/contracts/src/network.ts`

Retain unless N001 explicitly tightens with compatible additions:

- egress classes: `none | internal | registries | allowlist | internet`
- budget actions: `deny | throttle | terminate`
- metadata deny list via `METADATA_ENDPOINTS`
- `NetworkSpec`, `EgressPolicy`, `NetworkUsage`, `BudgetVerdict`
- current compile/evaluate helpers

### Existing policy compiler

`packages/network/src/policy.ts`

Useful seam:

```text
NetworkSpec
-> validateNetworkSpec
-> compileEgressPolicy
-> DestinationClassifier
```

Gap: this produces intended policy but does not prove that a specific revision is installed/current at the real packet boundary before execution.

### Existing generated enforcement reference

`packages/network/src/gateway-config.ts`

It contains deterministic Squid and worker nftables generators including metadata-first deny/default-deny semantics. Treat this as an implementation/reference candidate only. R001 proved the production path did not bind these generated artifacts into job admission/readiness.

## 4. Required semantic kernel

N001 should freeze the following minimal objects/concepts without over-designing transport:

### `NetworkPolicyRevision`

Immutable identity of the effective compiled network policy for one admitted job/assignment context.

Minimum identity must be deterministic from the policy content/config version or otherwise immutable and auditable. A mutable label such as `ECF_EGRESS_CLASS=registries` is insufficient.

### `NetworkEnforcementBinding`

Binds at least:

```text
job_id
lease_id
epoch
policy_revision
enforcer_id / enforcer_revision
bound_at
status = installing | ready | stale | unavailable | failed
```

The exact schema may vary, but currentness and identity must be explicit.

### Admission/readiness invariant

```text
select immutable NetworkPolicyRevision
-> bind/install at real packet enforcement boundary
-> verify exact enforcer + policy revision current
-> mark enforcement READY
-> only then permit Runtime READY / assignment execution
```

Missing/stale/unknown binding must fail closed for new execution admission.

### Enforcement invariants

1. metadata endpoints are denied regardless of egress class;
2. `none/internal/registries/allowlist/internet` semantics are enforced at the actual packet boundary, not merely in a classifier;
3. direct-IP and DNS-resolved traffic cannot bypass the class/metadata policy;
4. unavailable enforcement cannot silently become unrestricted egress;
5. stale policy after lease/job turnover cannot authorize successor traffic;
6. byte budget action is based on enforcement-path accounting sufficiently current to enforce the declared action;
7. cost enforcement is only claimed if the chosen production mechanism can enforce it at decision-grade time; otherwise `max_external_cost` is evidence/accounting/admission policy, not falsely advertised packet-time hard enforcement.

## 5. Evidence contract

N001 must define a sanitized evidence record binding at least:

```text
job_id
lease_id
epoch
policy_revision
enforcer_id / revision
enforcement_ready_at
observed destination/category
allow|deny
external/internal byte counters when applicable
budget action + action count
timestamp
```

No credentials, tokens, signed URLs, private keys or metadata response bodies.

Evidence must distinguish:

- control-plane intended policy;
- enforcement binding installed/current;
- actual enforcement observation/action.

## 6. Failure handling / adversarial matrix

N002 must later prove these oracles; N001 must make outcomes unambiguous:

1. unknown policy revision -> no Runtime READY;
2. stale binding after lease/epoch turnover -> no admission / old binding unusable;
3. enforcer unavailable during admission -> fail closed;
4. enforcer lost after runtime start -> declared fail-safe behavior; no silent unrestricted path;
5. metadata destination -> always deny;
6. `none` external destination -> deny;
7. `registries` unrelated external -> deny;
8. `allowlist` unlisted + direct-IP variant -> deny;
9. DNS rebinding/resolution to disallowed IP must not bypass policy;
10. byte threshold crossing -> exactly one declared destructive action where applicable;
11. reporting retry -> does not duplicate destructive enforcement action;
12. evidence identity mismatch -> fail closed / invalid evidence, never silently associate with another job/lease.

## 7. Mature references

### Internal primary references

Use first:

- `packages/contracts/src/network.ts`
- `packages/network/src/policy.ts`
- `packages/network/src/gateway-config.ts`
- `packages/network/src/accountant.ts`
- existing network tests listed above
- R001 exact E3 report/evidence

### External secondary references

- DSec #21: enforcement installed before runtime launch; useful ordering evidence only.
- Cloudflare Computer #13: egress/readiness separation; comparative only.
- E2B #20: comparative sandbox/network boundary only.

Do not copy mechanisms or use external evidence as runx validation.

## 8. Do / Don't

### Do

- define immutable policy + enforcer identity/currentness;
- bind enforcement readiness to runtime admission;
- retain mandatory metadata deny;
- distinguish intended config from installed/current enforcement;
- preserve truthful limits around cost enforcement;
- define deterministic failure/evidence oracles for N002;
- require repeated E3 after implementation.

### Don't

- do not claim existing Squid/nftables generators are deployed enforcement;
- do not treat private subnet timeout as policy enforcement;
- do not make gost environment variables the hard-gate contract;
- do not select eBPF or another mechanism by analogy;
- do not expand v0.3 into hostile multi-tenant sandboxing;
- do not claim E3 PASS before N002 repeats the real-environment matrix.

## 9. Exit condition

N001 is complete only when a normative contract candidate is Fresh Independently reviewed and frozen. Only then may N002 receive a bounded implementation/JIT Execution Pack.