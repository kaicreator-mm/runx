# L3 Implementation Evidence — D001 Break-glass EIP ownership and reconciliation

Status: **PRE-FREEZE / REFERENCE PACK READY**  
Task Pack: `docs/implementation/v0.3/task-packs/D001_eip-reconciliation.md`  
Product authority: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`  
Architecture: ADR-003 + ADR-010  
Prepared: 2026-09-29

## 1. Task intent

Make break-glass SSH resources restart-reconcilable without weakening the existing ownership protection.

Current same-process behavior works, but EIP identity is held only in provider-instance memory. After a process restart, `closeSsh()` can still revoke the ECF-marked security-group rule, but it no longer knows which temporary EIP ECF allocated and therefore cannot release it automatically.

The v0.3 contract is:

> Break-glass resource ownership must be a durable or deterministically reconstructable fact, not an in-memory convenience. Restart must not turn an ECF-owned temporary EIP into an undetectable cost leak, and cleanup must never delete a foreign EIP/rule without positive ownership evidence.

## 2. Selected references

### 2.1 Project-local source of truth

Aliyun:

- `packages/provider-aliyun/src/lifecycle.ts`
  - `openSsh()` authorizes a bounded SG rule and allocates/associates an EIP only when the instance lacks a public address;
  - the EIP allocation id is stored in `private readonly sshEips = new Map<string,string>()`;
  - `closeSsh()` revokes only rules carrying the ECF break-glass description;
  - after restart the map is empty and the source comment explicitly says manual EIP release is required.
- `packages/provider-aliyun/test/ssh.test.ts`
  - proves same-process open, idempotent SG handling, foreign-rule protection, and EIP release;
  - does **not** cover restart reconstruction.

Tencent:

- `packages/provider-tencent/src/lifecycle.ts`
  - repeats the same architecture: process-local `sshEips` map, temporary EIP allocation/association, ECF-described SG policy, same-process release.

Composition:

- `packages/cli/src/ssh-access.ts`
  - deterministic SSH port derives from lease id;
  - CLI delegates open/close to the provider and does not itself persist break-glass resource identity.

These paths establish the defect boundary without requiring a Research Demo: the loss of ownership identity on restart is explicit in source.

### 2.2 Mature external reference — Taskcluster Worker Manager

Reference: `taskcluster/taskcluster@d7391c8fe1fcd90f9ff1f23bae3339a7403c0f89`  
License: MPL-2.0  
Relevant source: `services/worker-manager/README.md`.

Taskcluster separates:

```text
provisioner: decide/request resources and persist worker/provider identity
scanner: re-read persisted non-stopped workers and reconcile provider reality
```

Its Azure lifecycle also persists individual resource/operation identities and advances cleanup/provisioning from observed cloud state rather than relying on process memory.

Reuse decision: **ADAPT lifecycle/reconciliation pattern**, not Taskcluster's worker schema/provider model.

For runx, the key reusable invariant is:

```text
request/ownership intent is durable
+
provider resource id is recorded when observed
+
restart reconciliation observes current cloud state
+
cleanup requires positive ownership evidence
```

## 3. Tests to emulate / add

Existing same-process SSH tests remain regression anchors. Add failure-focused cases for **both provider implementations** where supported by their fakes.

Required cases:

1. **Open + close same process remains correct**
   - ECF rule is revoked;
   - ECF-owned temporary EIP is unassociated/released;
   - foreign SG rules remain untouched.
2. **Restart after successful EIP association**
   - create/open with lifecycle instance A;
   - recreate provider/control composition as lifecycle instance B using the same durable ownership source;
   - close/reconcile from B releases the same EIP without relying on A's memory.
3. **Crash after allocation before association**
   - durable intent exists before or at the first irreversible provider mutation;
   - reconciliation finds/releases the owned unattached EIP or moves it to an explicit recoverable state;
   - no silent leak.
4. **Crash after association before final local success acknowledgement**
   - restart reconstruction identifies the owned EIP and instance association;
   - repeated close is idempotent.
5. **Foreign pre-existing public/EIP resource**
   - if ECF did not allocate/own it, close/reconcile MUST NOT release it;
   - only the ECF-owned SG rule is eligible for revocation.
6. **Durable ownership record exists but provider resource is already gone**
   - cleanup converges idempotently to released/not-found;
   - stale record can be retired safely.
7. **Provider API failure during unassociate/release**
   - ownership record remains recoverable/retryable;
   - error is surfaced with resource identity but no credentials;
   - retry does not create a second EIP or delete foreign state.
8. **Repeated open/close**
   - deterministic lease/instance key does not create unbounded duplicate ownership records;
   - reopening after a fully closed session is either a fresh explicit operation or a deterministic reuse per the frozen contract.

## 4. Contract / interface notes

### Required durable ownership fact

Exact storage placement is an implementation detail, but the logical record must be sufficient to reconstruct cleanup authority. At minimum it needs the equivalent of:

```text
BreakGlassResourceRecord
  deployment
  provider
  region
  lease_id
  instance_id
  ssh_port
  source_cidr or safe rule fingerprint
  eip_allocation_id (nullable until observed)
  ownership_source = ecf_allocated
  state = requested | allocated | associated | releasing | released | error
  updated_at
```

The JIT Execution Pack may choose the exact table/interface after inspecting the current integration base. It MUST NOT put this record back into provider-local memory as the only authority.

### Operation ordering

Preserve ADR-003's write-ahead principle across the new break-glass resource path:

```text
persist operation/ownership intent
-> perform provider mutation
-> persist observed provider resource id/state
-> continue association/rule operation
-> reconcile until terminal
```

Because cloud APIs and local persistence cannot share one transaction, every intermediate state must be retryable/reconcilable.

### Ownership boundary

Cleanup requires **positive ownership evidence**.

Acceptable authority may combine:

- durable local ECF ownership record;
- deployment/lease identity encoded in provider tags/name where supported;
- observed association to the expected instance;
- ECF-specific SG rule marker/derived port.

Do not infer EIP ownership merely because an instance currently has a public IP.

### Provider abstraction

Aliyun and Tencent API shapes differ. The common contract should describe lifecycle semantics; provider adapters own API-specific allocation/observe/unassociate/release details.

Do not leak provider-specific resource objects into the Admin public API.

## 5. Core implementation locations

Primary paths:

```text
packages/cli/src/ssh-access.ts
packages/provider-aliyun/src/lifecycle.ts
packages/provider-aliyun/test/ssh.test.ts
packages/provider-tencent/src/lifecycle.ts
packages/provider-tencent/test/* SSH lifecycle tests
packages/control-plane/src/store/** or another existing durable ECF store seam selected by the exact-base Execution Pack
packages/contracts/** only if a cross-package durable record/port is required
```

The exact durable-store location is **not** delegated to a lower-cost model as an architectural choice. Before dispatch, the Strong/L3/Execution Pack authority must bind the chosen store/port and allowed write set.

## 6. Failure patterns / boundaries

| Failure window | Required recovery |
|---|---|
| process exits before EIP allocation | durable intent may be cancelled/closed; no cloud residue |
| exits after allocate, before ID persistence | provider-side deterministic identity/tagging or another reconciliation key must make the resource discoverable; otherwise design is incomplete |
| exits after ID persistence, before association | scanner/reconcile can observe/release or resume safely |
| exits after association | restart close/reconcile can release the owned EIP |
| SG revoke succeeds, EIP release fails | keep retryable EIP ownership state; do not claim close complete |
| EIP is already missing | converge to released/not-found |
| observed EIP is foreign/unowned | refuse destructive release; emit evidence/finding |
| store/provider disagree | fail closed on destructive action until ownership is proven |

The `allocate → crash before recording allocation id` window is particularly important. A design that records only after allocation but provides no provider-discoverable ownership identity is still capable of leaking resources and is not sufficient.

## 7. Do / Don't

### Do

- preserve deterministic SSH port derivation and bounded source CIDR;
- preserve current foreign SG rule protection;
- use durable intent + observation/reconciliation rather than one-shot rollback assumptions;
- make close/reconcile idempotent;
- include both Aliyun and Tencent in contract/tests when both support the EIP path;
- surface orphan/retry evidence for operators.

### Don't

- do not release every EIP attached to an instance;
- do not treat an in-memory map as ownership authority;
- do not delete a rule merely because its port matches if ECF ownership marker is absent;
- do not mask a failed EIP release after successful SG revoke;
- do not redesign the general Lease model or provider architecture under this Task;
- do not make the lower-cost Builder decide persistence authority or destructive ownership semantics.

## 8. Reuse / license risk

Taskcluster is MPL-2.0. This Reference Pack uses its public lifecycle/reconciliation model as design evidence only. No Taskcluster source needs to be copied.

## 9. Acceptance / validation mapping

| Task acceptance | Evidence |
|---|---|
| restart cannot silently orphan ECF EIP | restart-after-association + crash-window tests |
| foreign resources protected | foreign-EIP/SG negative tests |
| cleanup retryable/idempotent | provider failure + already-gone + repeated-close tests |
| ownership inspectable | durable record/evidence assertion |
| real-provider confidence | release validation repeats one bounded Aliyun/Tencent break-glass lifecycle when assigned by VAL001 |

## 10. Model / execution routing

- Ownership/persistence semantics: **Strong/Web** before dispatch.
- Builder: `F1_BOUNDED_IMPLEMENTATION` after chosen durable-store seam and tests are fixed in the JIT Execution Pack.
- Review: **required** because destructive external-resource ownership and recovery are affected.
- Any proposal that changes general Lease authority, provider ownership tags globally, or public API semantics beyond this concern routes upward as `F3_ARCHITECTURE_REQUIRED`.