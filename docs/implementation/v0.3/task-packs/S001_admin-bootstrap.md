# Task Pack — S001 Admin bootstrap fail-closed hardening

Status: **PRE-FREEZE / PLANNED**

## Identity

- Task ID: `S001`
- Version: `v0.3`
- Lane: `security`
- Integration target: `version/v0.3.0`
- Planning checkpoint: `adfe6901d16586ff7c61fc717699c503f9e2aef2`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- Architecture: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md` + research addendum
- Pinned standard: `v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## Goal

Remove reusable insecure bootstrap credentials and make public/admin exposure fail closed without leaking generated credentials.

## Dependencies / activation

- Product/scope authority #11 must be resolved before this Task becomes `READY`.
- If #11 changes admin/security semantics, revise this pack before dispatch.

## Allowed write set

- admin authentication/bootstrap implementation and tests;
- control-plane/admin bind/config validation directly required by the concern;
- operator documentation for bootstrap/exposure behavior.

## Forbidden scope

- unrelated user/tenant authorization redesign;
- network enforcement architecture (#12/N001/N002);
- persistent workspace/sandbox features;
- weakening authentication to preserve compatibility.

## Acceptance

- no reusable `admin/admin` fallback remains;
- first-use/admin bootstrap secret is explicit or securely generated;
- public/external bind cannot silently start with insecure bootstrap state;
- secrets are not written to normal logs/evidence;
- existing authenticated admin/session/API behavior remains regression-covered.

## Required gates

- focused auth/session/API tests;
- bind/config fail-closed integration test;
- secret-leak negative assertions;
- required independent review before merge.

## Validation ownership

Concern-owned focused validation; version closure owns release-level security journeys.

## Review policy / risk

- Review: `required`
- Risk: `high`

## L3 / model routing

- L3: **REQUIRED before dispatch**; security semantics and failure behavior must be explicit.
- Preferred preparation: Strong/Web for contract, threat boundary and negative oracle.
- Preferred implementation: strong coding model or bounded lower-cost Builder after L3/Execution Pack exists.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution

- Merge target: `version/v0.3.0`
- JIT task branch and exact-base Execution Pack are created only when dependencies are satisfied.
- Execution Pack must map exact files/tests and may narrow this pack; it may not redefine authentication semantics.
