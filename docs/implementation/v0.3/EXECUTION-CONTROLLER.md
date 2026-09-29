# runx / ECF v0.3 — Live Execution Controller

Status: **FROZEN DAG / MATERIALIZED / EXECUTION IN PROGRESS**  
Integration branch: `version/v0.3.0`  
Controller checkpoint when written: `0d08cfe5751ffa4060ef00e35864237ae27258e8`  
Frozen Task DAG checkpoint: `e9af5cef2677c3e9fff93610e790c2c91e9911c1`  
Task registry: `docs/implementation/v0.3/TASK_PACKS.json`

This file is a live routing/currentness controller. It does not replace Product, L2, frozen Task DAG, Task Packs, L3 or exact contract authorities.

## 1. Current critical gates

### E001 / execution delivery

- Contract Task: #40
- Required Fresh Independent review: #31
- #31 status: **AWAITING_FRESH_INDEPENDENT_REVIEWER**
- E002 implementation Task: #42 — **BLOCKED_ON_E001_FREEZE**

Do not start #42 until #31 returns `FINAL=PASS`, E001 is marked FROZEN, and a post-contract JIT L3/Execution Pack is generated from the then-live integration HEAD.

### N001 / network enforcement

- Contract Task: #41
- Required Fresh Independent review: #32
- #32 status: **AWAITING_FRESH_INDEPENDENT_REVIEWER**
- N002 implementation Task: #43 — **BLOCKED_ON_N001_FREEZE**

Do not start #43 until #32 returns `FINAL=PASS`, N001 is marked FROZEN, and a post-contract JIT L3/Execution Pack is generated from the then-live integration HEAD.

## 2. READY implementation batch

The following Tasks already have durable exact-base Execution Packs + `LOCAL_AGENT_PROMPT.md` and may run without waiting for #31/#32:

| Task | Issue | Branch | Exact JIT base | Routing |
|---|---:|---|---|---|
| S001 | #33 | `task/v0.3-S001-admin-bootstrap` | `111ba81e...` | READY_FOR_BUILDER / REQUIRED review |
| D002 | #35 | `task/v0.3-D002-node-image-durability` | `111ba81e...` | **READY_FOR_BUILDER / PRIORITY** / REQUIRED review |
| W001 | #37 | `task/v0.3-W001-woodpecker-318` | `111ba81e...` | READY_FOR_BUILDER / lower-cost preferred |
| I001 | #38 | `task/v0.3-I001-worker-image-provenance` | `111ba81e...` | READY_FOR_BUILDER / local-or-lower-cost mechanics |
| V001 | #39 | `task/v0.3-V001-validation-harness` | `111ba81e...` | READY_FOR_BUILDER / lower-cost preferred |

No production PR was open for these Tasks when this controller checkpoint was written.

### Dispatch priority

Run **D002/#35 first or at least without competing Store/schema writers** because its merge unblocks fresh JIT generation for both D001 and D003.

Safe parallel batch while D002 runs:

```text
#35 D002  (priority; owns Store/schema/sqlite)
#33 S001  (admin auth/bootstrap write set)
#37 W001  (woodpecker adapter/profile write set)
#38 I001  (image build/provenance write set)
#39 V001  (validation harness/tests; no production-semantics changes)
```

Each concern remains one concern / one PR. Do not combine them for convenience.

## 3. Deliberately deferred READY Tasks

### D001 / #34

Status: **READY_WAITING_WRITESET_D002**.

Reason: D001 needs the same live Control Plane durable Store/schema seam currently owned by D002. A pre-D002 JIT implementation map would become stale and would create avoidable merge/authority conflict.

Strong semantic authority is already bound in:

`docs/implementation/v0.3/l3/D001_provider-eip-evidence-2026-09-29.md`

Required direction is fixed:

```text
durable write-ahead BreakGlass intent
+ deterministic provider allocation identity
+ provider rediscovery after restart/ambiguous response
+ positive ownership proof before destructive cleanup
```

After #35 merges: reread live integration HEAD, Store/schema and provider lifecycle APIs; then create a fresh D001 task branch/JIT pack. Do not reuse the old `111ba81e` implementation map.

### D003 / #36

Status: **READY_WAITING_WRITESET_D002**.

Reason: D003 owns `SqliteStore` single-active admission and therefore must bind to the post-D002 Store/schema shape.

Frozen behavior remains:

- file-backed SQLite acquires lifetime EXCLUSIVE admission before readiness;
- `:memory:` stays unaffected;
- second active process fails closed;
- clean/crash exit permits successor recovery;
- separate-process tests required;
- no HA/NFS/WAL claim.

After #35 merges: generate a fresh D003 JIT pack from the live integration HEAD.

## 4. Merge/currentness rule

For every Builder PR:

1. bind review to exact PR HEAD;
2. validate only the Task-owned concern plus required regression gates;
3. merge to `version/v0.3.0` immediately after required review/validation PASS;
4. after every merge, refresh downstream JIT currentness before dispatch;
5. never carry a stale implementation map across a shared write-set merge.

Task PASS is not Release PASS.

## 5. Downstream chain

```text
#31 PASS -> #40 E001 FROZEN -> post-contract JIT -> #42 E002
#32 PASS -> #41 N001 FROZEN -> post-contract JIT -> #43 N002

#35 D002 merge -> fresh JIT -> #34 D001
                 -> fresh JIT -> #36 D003

#33 + #34 + #35 + #36 + #37 + #38 + #39 + #42 + #43
-> #44 INT001
-> #45 VAL001 exact-SHA validation
-> #46 C001 Version Closure / release qualification
```

## 6. Controller stop conditions

Do not advance a blocked lane merely because an Issue exists. Stop/escalate when:

- #31/#32 independence cannot be satisfied;
- a Builder needs files outside its bounded write set;
- a Task would change frozen product/architecture semantics;
- real-provider/local validation is required but unavailable;
- implementation evidence contradicts the frozen contract;
- a shared write-set merge makes a queued JIT pack stale.
