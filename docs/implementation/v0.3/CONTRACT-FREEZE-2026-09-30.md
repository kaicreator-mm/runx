# v0.3 E001 / N001 Contract Freeze — 2026-09-30

This is the Controller's explicit freeze record after REQUIRED Fresh Independent review. It **pins unchanged normative contract blobs**; the reviewed contract files themselves MUST NOT be edited simply to change their candidate status, since that would invalidate exact-blob review identity. Frozen Task DAG remains `e9af5cef2677c3e9fff93610e790c2c91e9911c1`; this is an additive execution-authority record, not a DAG/product/L2 change. PR PASS is not Release PASS.

## E001 — FROZEN / E002 eligible for fresh post-freeze JIT

- Normative file: `docs/implementation/v0.3/contracts/E001-assignment-delivery-contract.md`
- **Exact frozen blob: `566f2f9bb26ce6de7e1a7ac7c8abd6f0385dddd8`** (repair commit `aa0bd5570ad5bb9f62c96bc9bceba5e4f29843b2`).
- Research/L2: R002/#25, adopted review #27; classification `NARROW_DELIVERY_DEDUPE`.
- Fresh Independent R2: **#54 comment `5906856459`**: independence/exact blob/all technical dimensions PASS; terminal duplicate P1 CLOSED; P0=0, P1=0, P2=0, P3=0; `E001_FREEZE=APPROVE`, `E002_ROUTE=UNLOCK_AFTER_E001_FREEZE`, `FINAL=PASS`.
- **Controller decision: E001 FROZEN** against the above exact blob. Same Agent incarnation, same consistent immutable post-terminal assignment redelivery is an admission no-op: no new queue/run/terminal transition/result/outcome replacement or implicit retry; status convergence derives only from existing terminal authority. Existing identity conflict, attempt/epoch fencing and side-effect no-auto-replay rules hold. No cross-restart/exactly-once claim.
- **Routing: E002/#42 is eligible for a new post-freeze L3/JIT/Execution Pack from then-live `version/v0.3.0`; do not use pre-freeze implementation maps.** E002 must independently validate the exact R002 oracle and adversarial terminal negative.

## N001 — FROZEN / N002 eligible after explicit L3/Task Pack rebind

- Normative file: `docs/implementation/v0.3/contracts/N001-network-enforcement-contract.md`
- **Exact frozen blob: `54491ead5bfddf09505b2ac48d41e4fba42c6ef4`** (repair commit `badaebbe2276fe482dcb41e40c52c78d4715adb3`).
- Research/L2: R001/#12 real E3 FAIL, adopted review #29; classification `CURRENT_DEPLOYMENT_AND_MECHANISM_GAP`.
- Fresh Independent R1: **#55 comment `5906876032`**: independence/exact blob/all technical dimensions PASS; cost-fallback P1 CLOSED; P0=0, P1=0, P2=1, P3=0; `N001_FREEZE=APPROVE`, `N002_ROUTE=UNLOCK_AFTER_N001_FREEZE`, `FINAL=PASS`.
- **Controller decision: N001 FROZEN** against the above exact blob. `max_external_cost` is a non-downgradable hard requirement: without a proven CURRENT policy/binding-specific hard cost enforcement capability, refuse execution admission before Runtime READY; post-hoc accounting never silently substitutes. Immutable policy revision, bound/current enforcer, metadata deny, real packet-class/DNS/direct-IP hard gates, enforceable byte accounting and truthful sanitized action evidence remain required. The present deployment is NOT certified as satisfying N001, and no particular mechanism is preselected.
- **#55 P2 handoff rebind / canonical precedence:** the above reviewed N001 normative blob and this freeze record **supersede only conflicting pre-repair references** in `docs/implementation/v0.3/task-packs/N001_network-contract.md` (old blob `0a90eadfa47d6c4121e8fde7e3ef583a9bdb9403`, old #32 gate) and `docs/implementation/v0.3/l3/N001_network-contract.md` §4(7) (old accounting/admission fallback wording). Those older text passages are historical source evidence, not current implementation authority. The exact new rule is: if `max_external_cost` is requested but a current, proven, decision-grade real hard-cost enforcer is unavailable, the policy is UNSUPPORTED and admission MUST fail closed before READY. Do not relabel accounting as enforcement. The post-freeze N002 L3/JIT **must explicitly carry this successor precedence** and bind #55, not the obsolete #32 candidate.
- **Routing: N002/#43 is eligible for a new post-freeze L3/JIT/Execution Pack from then-live `version/v0.3.0`; never start from the stale N001 Task Pack/L3 references alone.** Repeated real E3 is still mandatory before release acceptance.

## Parallel/currentness rules

E002 and N002 may be prepared in parallel because their contract authorities and intended implementation domains differ, **subject to a fresh exact-base changed-path/write-set intersection check before parallel Builder dispatch**. Both remain separate focused PRs with their own validation and REQUIRED review. Central Store/sqlite writers D001 then D003 remain serialized. S001/I001/D001 failed reviewer gates are not modified or waived by these contract freezes. After any integration production merge, reevaluate actual overlap; re-JIT or serialize if necessary.
