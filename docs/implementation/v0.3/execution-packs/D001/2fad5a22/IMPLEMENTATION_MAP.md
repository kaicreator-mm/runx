# D001 Exact-base Implementation Map

Base: `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`

## Bound durable seam

Use the post-D002 Control Plane SQLite Store.

Exact-base facts:

- `packages/control-plane/src/server.ts` exposes `ControlPlane.store: Store` and constructs one long-lived `SqliteStore(config.dbPath)`.
- `packages/cli/src/compose.ts` returns `System.cp`, so `packages/cli/src/ssh-access.ts` can use `system.cp.store` without creating a second database authority.
- Therefore D001 local ownership persistence is implemented in `packages/control-plane/src/store/schema.ts` + `packages/control-plane/src/store/sqlite.ts` and orchestrated from `packages/cli/src/ssh-access.ts`.

Do not create a provider-local DB/store.

## Exact provider defects

### Aliyun

`packages/provider-aliyun/src/lifecycle.ts` currently:

```text
private sshEips Map
allocateEipAddress(name=ecf-ssh-<instance>)
-> associateEipAddress
-> sshEips.set(instanceId, allocationId)
```

`closeSsh()` only releases the EIP if that process-local map contains the allocation id. Remove this map as ownership authority.

Extend `packages/provider-aliyun/src/client.ts` structural VPC surface only as needed for:

- deterministic `ClientToken` on allocation;
- deterministic ECF name/tags;
- describe/rediscover EIP by recorded id or deterministic ECF identity;
- observe association/ownership fields used by the lifecycle.

### Tencent

`packages/provider-tencent/src/lifecycle.ts` has the same process-local `sshEips` defect around `AllocateAddresses -> AssociateAddresses -> Map.set`.

Extend `packages/provider-tencent/src/client.ts` only as needed for:

- `ClientToken`;
- deterministic `AddressName` + tags;
- `DescribeAddresses`/rediscovery;
- association/ownership observation.

## Provider/CLI contract seam

Keep orchestration in `packages/cli/src/ssh-access.ts` because it has both the durable Store and the selected provider.

Update the existing contracts break-glass provider shape under `packages/contracts/**` minimally so one operation can carry deterministic ownership identity and return/observe provider allocation identity. Acceptable shape is equivalent to:

```text
openSsh({ ..., operationId, ownershipIdentity })
  -> { publicIp, eipAttached, allocationId?, providerIdentity? }

close/reconcileSsh({ ..., operationId, allocationId?, providerIdentity })
  -> observed/released outcome
```

The exact names may follow existing contract style, but semantics above are fixed. Do not expose raw cloud SDK objects.

## Store seam

Add one focused table/DAO for durable break-glass records. Required Store operations are equivalent to:

```text
createBreakGlassIntent(record)
getBreakGlassByOperation(operationId)
updateBreakGlassObservedAllocation(...)
updateBreakGlassState(...)
listNonterminalBreakGlass(... optional only if needed for reconcile)
```

Identity conflicts must fail closed; updates must not silently rebind one operation to another provider/instance/resource.

## Tests

Prefer new focused test files rather than broad rewrites. Reuse existing Aliyun/Tencent SSH fakes and add deterministic rediscovery/idempotency controls to them. Add a real file-backed SQLite Store reopen case and CLI orchestration restart case.

## Explicit non-changes

- no changes to general Lease lifecycle;
- no D003 locking changes;
- no N001/N002 network policy work;
- no generic provider tag migration;
- no release of resources solely because they are attached/public.
