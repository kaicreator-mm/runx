# ENV002 — Environment Lifecycle Execution Contract

## 1. Authority and outcome

Implement one control-plane Environment lifecycle concern under frozen W1-R1 authority. The implementation must provide durable Environment, RuntimeOwner, EnvironmentOperation and EnvironmentExecution state plus transactional admission/CAS helpers. It consumes merged ENV001, CHK001, RT003 and ALLOC001 authority; it does not redefine them.

Success is a bounded control-plane service and additive SQLite persistence that make the ENV001 state/admission model executable, preserve RT003 RuntimeRevision references, compose with ALLOC001 ownership, survive process restart without replaying effects, and expose fenced helpers that ENV003/CHK002/RES001/RES002 can later call.

The exact execution identity, dependency completion SHAs, S1 ownership and task branch are the values bound in `MANIFEST.yaml`. Claim-time mismatch is `PACK_STALE_MATERIAL` or `PACK_INVALID`; the executor must not rewrite identities.

## 2. Frozen semantic kernel

The following predicates are unchanged from W1-R1 and are normative:

- **ENV002-K1** `|live owners(env)| ≤ 1 ∧ |active ops(env)| ≤ 1 at every commit.`
- **ENV002-K2** `admission(kind, state, active op) follows the ENV001 matrix exactly; transitional states reject Execute/Save/Release/Resume/Delete except as the matrix allows.`
- **ENV002-K3** `every phase/terminal write is CAS on (env, op token, generation, owner, state_version).`
- **ENV002-K4** `tombstoned(env) ⇒ every subsequent claim/callback/list (non-admin normal listing) rejects or hides.`
- **ENV002-K5** `READY commit requires all four verified facts (owner, actual digest = revision digest, root materialized, enforcer ready).`
- **ENV002-K6** `deleting an Environment never removes a revision still referenced by another consumer.`

## 3. Service boundary

Use one cohesive control-plane service (`packages/control-plane/src/environments.ts`, or a cohesive split below `environments/**`) over injected `Store`, merged RT003 revision visibility/read helpers, merged ALLOC001 Environment allocation operations, clock and deterministic id/token factories.

The service is trusted-domain code. HTTP authentication/parsing, agent transport, node commands, Save/Restore codec, Release/Resume sequencing and production CLI composition are outside this task.

### 3.1 Create

`create(principal, revision_id, workspace_contract, compute, network, request_key)` must:

1. resolve the RuntimeRevision through RT003 and require READY + principal visibility;
2. compute the immutable request input hash deterministically;
3. in one short SQLite transaction, either observe the same existing create request or persist `Environment(state=CREATING,generation=1,state_version=...)`, its CREATE operation, and the exact RT003 `RuntimeConsumerReference{consumer_kind=environment, consumer_id=env_id}`;
4. request allocation through the merged ALLOC001 Environment seam using one deterministic effect identity outside the metadata transaction;
5. persist the resulting allocation/effect observation under the current operation fence without inventing a Job row;
6. retain partial ownership truth on every later failure. No automatic retry may create a second allocation identity.

Same request key + same input converges on the same Environment/operation. Same key + different input is a typed conflict before a new effect.

### 3.2 Operation admission and progression

`claimOperation(env, kind, request_key, input_hash, expected_state_version)` performs tenant authorization, tombstone check, current state read, active-op exclusion and `admitEnvironmentOperation(...)` from ENV001 inside one transaction. It creates at most one active operation. Replays of the same key+input observe the original operation; key reuse with different input conflicts.

`advancePhase` and `completeOperation` are Store-backed CAS operations. Every mutation must match the current env id, operation token/id, expected generation, expected/current owner where the operation requires one, and expected `state_version`. Stale input returns a typed conflict and performs zero mutation.

Service code must not implement a second admission table beside the ENV001 predicate.

### 3.3 READY commit

`commitReady(...)` accepts only authenticated ENV003 verification facts and commits READY atomically with the owner attachment under the current CREATE operation fence. The transaction must prove all of:

- the Environment and CREATE operation are current and non-tombstoned;
- the owner id/generation/allocation attachment are the exact current ownership identities;
- the referenced RT003 revision is still READY and immutable;
- `actual_digest` equals the revision manifest digest;
- workspace-root materialization is positively verified;
- the network enforcer is positively ready.

Missing/false/unknown facts cannot be coerced into READY. The Store commit inserts/activates exactly one live `RuntimeOwner`, updates the Environment current owner/state/version and advances/completes the current CREATE operation in one transaction.

### 3.4 Execution records

For a READY, idle, non-tombstoned Environment with no active conflicting operation, admit at most one live execution (`ACCEPTED|STARTED`) per Environment. Store exact `(env_id, execution_id, op_id, owner_id, generation, agent_incarnation_id)` identity plus immutable spec and bounded private output refs.

ENV003 later supplies terminal/ambiguous facts. Recording them is a fenced callback: exact current Environment/owner/generation/op/execution identity must match; tombstoned or stale callbacks perform zero mutation. A command terminal fact never releases the Environment allocation.

History listing is tenant-authorized, newest/oldest deterministic, and requires a bounded limit enforced by the service/Store. It does not expose private data cross-tenant.

### 3.5 Delete and tombstone

Delete admission follows ENV001 exactly and conflicts with a live operation. ENV002 does not orchestrate allocation release. Final tombstoning accepts only a typed ownership-closure fact produced from ALLOC001 authority: exact allocation released, or positively confirmed absence when no allocation ever attached.

One transaction must then:

- re-check the DELETE operation/current generation/owner/state_version fence;
- set the Environment tombstone/DELETED state and finish the operation;
- end/remove the live RuntimeOwner reference as applicable;
- remove only this Environment's RT003 `RuntimeConsumerReference`;
- record physical purge truth as `PENDING` or `DEFERRED` rather than claiming deletion of durable external material.

Normal listing hides tombstones. Every later claim or callback rejects. Revision retention is decided by RT003 reference truth: removing this one reference never authorizes deletion when another consumer remains.

### 3.6 Restart/reconstruction

Opening the same file-backed Store reconstructs non-terminal Environment operations and live ownership as durable facts. A non-terminal operation after restart is returned as `requires_verification`; ENV002 grants no new writer authority until ENV003 positively reports the old writer fenced/quiescent. No node/provider/storage effect is automatically replayed.

A failed/partial Create keeps its ALLOC001 allocation row/effect identity observable for explicit later cleanup. Recovery code reads; it does not mint a new effect identity.

## 4. Store and migration contract

S1 edits are limited to `packages/control-plane/src/store/schema.ts` and `packages/control-plane/src/store/sqlite.ts`, rebased on the already-merged RT003 and ALLOC001 fragments.

Required additive durable surfaces are Environment, RuntimeOwner, EnvironmentOperation and EnvironmentExecution records, with database-backed constraints for one live owner, one active operation, idempotency identity, and one live execution. Use existing RT003 consumer-reference storage rather than a second reference table, and existing ALLOC001 allocation storage rather than a second allocation ledger.

The SQLite startup path must gain an explicit schema compatibility version gate. It may migrate supported older additive schemas forward, but must reject a database whose schema version is newer than this binary's supported version before normal service use. No destructive down-migration is allowed. Migration from the v0.3 database must preserve existing Job/runtime-ref rows and their semantics.

External effects are never performed inside SQLite transactions. Short `BEGIN IMMEDIATE`/equivalent transactions own claims, CAS transitions, READY commit and tombstone/reference removal.

## 5. Required evidence and gates

Tests must be named with their ENV002 oracle IDs and cover every item in `TEST_MATRIX.yaml` and `FAILURE_MATRIX.yaml`. File-backed SQLite is mandatory for crash/reopen and migration cases; `:memory:` is insufficient for those oracles.

After the final code commit C, the Local Validator runs the manifest gates in a clean checkout on the routed WSL Linux tuple. Any evidence commit E may touch only `verify/v0.4-env002/**` and must bind C/tree/host/commands/exits/counts. Web implementation never claims those gates ran.

A fresh Strong-capable independent review is required on the exact candidate head after validation. Builder, Validator and Reviewer roles remain independent per the project protocol.

## 6. Stop conditions / forbidden scope

Stop and report the owning failure class instead of widening scope if implementation requires any of: edits to `packages/contracts/**`; allocator internals; provider calls; gateway/runner/agent handlers; node commands; checkpoint codec/publication; Release/Resume orchestration; API/UI; scheduler replacement/fake Job rows; root manifests/lockfile; build engine; registry deletion; automatic effect replay; HA/multi-active semantics.

A missing/changed RT003 or ALLOC001 merged seam, S1 collision, or inability to express the required atomicity inside the bound Store is `EXECUTION_PACK_INVALID`/`TASK_PACK_DEFECT` for Controller adjudication, not executor design authority.
