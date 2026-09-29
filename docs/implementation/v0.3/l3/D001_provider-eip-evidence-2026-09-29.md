# D001 Provider EIP Evidence Addendum — 2026-09-29

Status: **ADDITIVE L3 AUTHORITY / PRE-JIT**  
Parent L3: `docs/implementation/v0.3/l3/D001_eip-reconciliation.md`  
Task: D001 / Issue #34

## 1. Why this addendum exists

Exact-base source inspection confirmed that both current provider implementations allocate/associate a temporary break-glass EIP and only afterwards save its provider resource ID in an in-process `sshEips` map. Replacing that map with a durable write after `openSsh()` returns would still leave an unsafe crash window:

```text
provider allocation succeeds
-> process dies before durable allocation_id record
-> EIP exists but local ownership id is absent
```

Therefore D001 requires **both** durable write-ahead local intent and provider-side idempotent/discoverable identity.

## 2. Exact runx source facts

### Aliyun

Current `packages/provider-aliyun/src/lifecycle.ts`:

- has `private readonly sshEips = new Map<string,string>()`;
- calls `allocateEipAddress({ regionId, bandwidthMbps: 5, name: ecf-ssh-<instance> })`;
- then associates the returned allocation ID;
- only after association stores the ID in `sshEips`;
- close uses only that map to know which EIP may be destructively unassociated/released.

Current `packages/provider-aliyun/src/client.ts::VpcClientLike` models allocate/associate/unassociate/release but not rediscovery and does not currently expose `ClientToken`/tags in its `allocateEipAddress` structural input.

### Tencent

Current `packages/provider-tencent/src/lifecycle.ts` follows the same in-memory pattern: allocate -> associate -> `sshEips.set(instanceId,addressId)`.

Current `packages/provider-tencent/src/client.ts::CvmClientLike` models `AllocateAddresses`/associate/disassociate/release as optional actions but does not expose the provider's current idempotency/name/tag/Describe surface needed for restart rediscovery.

## 3. Current provider capabilities — official API evidence

### Alibaba Cloud VPC

Official VPC `AllocateEipAddress` supports:

- `ClientToken` for request idempotency;
- `Name` and tags/resource metadata on the EIP allocation path.

Official `DescribeEipAddresses` can query EIPs by region and provider identity fields and returns the EIP name/allocation information; current API also supports provider-side filtering/tag use.

Architecture consequence: D001 may safely derive one deterministic break-glass allocation token/name/tag tuple from stable ECF operation identity and rediscover the resource after process loss rather than relying on the local map.

### Tencent Cloud VPC

Official VPC `AllocateAddresses` supports:

- `ClientToken` for idempotent allocation;
- `AddressName`;
- `Tags`.

Official `DescribeAddresses` returns EIP identity/association/tag information and supports EIP/address/tag filtering.

Architecture consequence: Tencent's break-glass EIP lifecycle should use the VPC EIP authority needed for deterministic allocation/rediscovery instead of treating the current process-local CVM structural shim as sufficient recovery authority.

## 4. Frozen D001 provider-ownership model

The JIT implementation must realize an equivalent of:

```text
persist BreakGlass operation intent
  operation_id / deployment / provider / region / lease / instance / port / cidr
  deterministic provider allocation token
  deterministic ECF name/tag identity
  state=requested

-> provider allocate using deterministic ClientToken + ECF identity
-> persist observed allocation_id/address as soon as observed
-> associate / authorize SG rule
-> persist associated/ready state

on restart/reconcile:
-> read durable nonterminal intents
-> rediscover provider resource by recorded allocation_id OR deterministic ECF provider identity
-> prove ownership/expected instance association
-> resume or cleanup idempotently
```

The deterministic provider identity MUST be unique enough to distinguish one break-glass operation and MUST include/derive stable ECF ownership context such as deployment + lease/instance + operation id. Exact cloud field lengths/formats are provider-owned.

## 5. Crash windows that must close

1. crash before allocate: durable intent exists; no cloud resource required;
2. ambiguous allocate response: retry same provider `ClientToken`, do not blindly allocate another EIP;
3. crash after allocation before local allocation-id persistence: rediscover using deterministic provider name/tag/token-derived operation identity;
4. crash after association before local final state: rediscover association and resume/cleanup;
5. local durable record exists but EIP already gone: converge to released/not-found;
6. provider resource discovered without positive ECF identity: do not release;
7. provider/local identity conflict: fail closed on destructive action and surface operator evidence.

## 6. Required JIT write-set decision after D002 merge

D001 remains `READY_WAITING_WRITESET_D002` because its durable record will share the Control Plane Store/schema/sqlite seam currently owned by #35.

After D002 merges, Controller must re-read the live Store API and bind:

- one durable BreakGlass record/table/DAO seam;
- CLI `System.cp.store`/equivalent access path;
- provider interface additions for idempotent allocation and rediscovery;
- Aliyun/Tencent adapter-specific discover/ownership implementations;
- focused fake tests and restart/reconcile tests.

The bounded Builder MUST NOT choose an alternative persistence authority.

## 7. Non-goals

- no general Lease redesign;
- no broad provider tag migration;
- no public Admin/provider-resource object exposure;
- no deletion of unproven/foreign EIPs;
- no reliance on public IP presence alone as ownership proof;
- no claim that local SQLite alone makes cloud allocation atomic.

## 8. External source classification

Alibaba/Tencent official API documentation is used only to establish provider capability for idempotency/rediscovery. Project-local exact-base tests and subsequent real-provider validation remain required to prove runx behavior.