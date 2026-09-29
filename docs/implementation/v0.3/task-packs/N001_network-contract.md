# Task Pack — N001 Network enforcement contract and evidence model

Status: **FROZEN-DAG TASK / CONTRACT_CANDIDATE_AWAITING_REVIEW_#32**

## Identity
- Task ID: `N001`
- Version: `v0.3`
- Lane: `network-contract`
- Integration target: `version/v0.3.0`
- Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- Architecture authority: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md` U-01
- R001 authority: #12 + Fresh Independent R1 #29 comment `5894419772`
- L3: `docs/implementation/v0.3/l3/N001_network-contract.md`
- Contract candidate: `docs/implementation/v0.3/contracts/N001-network-enforcement-contract.md`
- Contract candidate checkpoint: `b8c3acaf8110eff5003ed54d52bcb5976782e44a`
- Contract blob: `0a90eadfa47d6c4121e8fde7e3ef583a9bdb9403`
- Required Fresh Independent contract review: **#32**

## Activation
U-01 is adopted as `RESOLVED / FAIL / CURRENT_DEPLOYMENT_AND_MECHANISM_GAP` with demonstrated metadata, policy-binding and budget-enforcement gaps. N001 is ACTIVE.

## Goal
Freeze a mechanism-neutral production network enforcement/readiness/evidence contract that closes the exact R001 gaps without pretending the current path already enforces them.

## Required contract
- immutable complete `policy_revision`;
- explicit job/lease/epoch + enforcer identity/currentness binding;
- policy select -> bind/install -> verify current -> enforcement READY -> runtime execution ordering;
- mandatory metadata deny independent of class;
- real packet-boundary enforcement for egress classes;
- DNS/direct-IP bypass closure requirements;
- missing/stale/unknown/unavailable enforcement fails closed for new admission;
- byte threshold action uses enforcement-path accounting;
- cost hard-enforcement claimed only if a decision-grade mechanism exists;
- evidence distinguishes intended policy, installed/current binding and observed action;
- destructive action retries are idempotent;
- repeated real E3 required after N002.

## Allowed write set
- network contract/schema/evidence definitions;
- contract/adversarial tests or seeds;
- architecture/contract docs.

## Forbidden scope
- N002 implementation;
- choosing eBPF/Squid/nftables/gost solely by analogy;
- hostile multi-tenant isolation expansion;
- false E3/release-readiness claims.

## Acceptance
- candidate is implementation-decidable but mechanism-neutral;
- fail-closed readiness/currentness is unambiguous;
- metadata/egress/budget/evidence semantics are explicit;
- migration prevents partially upgraded workers being mistaken as enforcement-ready;
- N002 receives a deterministic adversarial oracle.

## Required gates
- contract/adversarial oracle;
- Fresh Independent **#32 FINAL=PASS** before N001 freeze.

## Validation ownership
N001 owns contract correctness; N002 owns implementation and repeated E3; VAL001 owns release truth.

## Review / model routing
- Risk: `critical`
- Review: `required`
- Agent freedom: `F3_ARCHITECTURE_REQUIRED`
- Strong architecture/security model owns contract semantics; bounded/local Builder starts under N002 only after freeze.

## Dependency / execution
- Stage-2 research is closed.
- N002 is required but `BLOCKED_ON_N001_FREEZE`.
- No N002 production branch/Execution Pack before #32 PASS and READY admission.
