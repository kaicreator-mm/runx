# D001 Execution Contract — Break-glass EIP restart reconciliation

Exact base: `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`

## Durable authority

Use the existing Control Plane SQLite `Store` as the only local durable authority for break-glass operation ownership. Do **not** add a provider-local persistence database and do not keep `sshEips` as ownership authority.

Introduce a focused durable record equivalent to:

```text
BreakGlassResourceRecord
  operation_id
  deployment
  provider
  region
  lease_id
  instance_id
  ssh_port
  source_cidr
  provider_identity
  allocation_id nullable
  public_ip nullable
  state=requested|allocated|associated|releasing|released|error
  last_error nullable
  created_at
  updated_at
```

`operation_id` must be deterministic for one break-glass lifecycle and derived from stable ECF context, at minimum deployment + provider + lease/instance identity. A retry of the same lifecycle must reuse it; a genuinely new lifecycle after terminal release may create a new explicit operation identity.

## Composition boundary

`packages/cli/src/ssh-access.ts` is the orchestration boundary because it has access to both `system.cp.store` and the selected `SshAccessProvider`.

Required ordering for `open`:

```text
compute port/cidr + deterministic operation identity
-> persist REQUESTED intent in Control Plane Store
-> call provider open using that deterministic identity
-> provider performs idempotent/discoverable allocation
-> persist observed allocation/provider identity immediately when returned/observed
-> persist ASSOCIATED/READY state
-> return access result
```

Required ordering for `close` / reconciliation:

```text
read durable record
-> provider observe/rediscover by allocation_id OR deterministic provider identity
-> prove positive ECF ownership and expected association
-> mark RELEASING
-> revoke only ECF-owned SG rule
-> unassociate/release only positively-owned EIP
-> mark RELEASED
```

If provider reality and durable state disagree, destructive cleanup fails closed until ownership is positively proven.

## Provider contract

Extend the existing break-glass provider surface only as much as required to support:

- deterministic provider allocation identity/idempotency input;
- returning/observing provider allocation identity;
- rediscovery after ambiguous allocation/restart;
- cleanup using a durable allocation id or deterministic provider identity;
- positive ownership proof before destructive release.

Aliyun must use provider-supported `ClientToken` plus deterministic ECF name/tag identity. Tencent must use provider-supported `ClientToken` plus deterministic `AddressName`/tags. Provider-specific field length/format normalization stays in the provider adapter.

A plain public IP match is never ownership proof.

## Crash-window rules

1. Before allocate: durable REQUESTED intent already exists.
2. Ambiguous allocate response: retry/reconcile with the same provider idempotency identity; never blindly allocate a second EIP.
3. Allocate succeeded before local allocation-id persistence: rediscover by deterministic provider identity and persist the observed id.
4. Associated before final local acknowledgement: restart observes association and resumes/cleans up idempotently.
5. Already-gone owned EIP: converge to RELEASED/not-found.
6. Foreign/unproven EIP: do not release; retain actionable evidence/error.
7. Release failure after SG revoke: retain retryable ownership state; do not claim close complete.

## Scope boundary

Do not redesign general Lease authority, general provider tagging, admin public schemas, network enforcement, or D003 locking. The Store additions must be limited to the break-glass ownership concern.
