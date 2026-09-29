# Task Pack — S001 Admin bootstrap fail-closed hardening

Status: **PRE-FREEZE / PLANNED**

## Identity

- Task ID: `S001`
- Version: `v0.3`
- Lane: `security`
- Integration target: `version/v0.3.0`
- Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- Architecture: ADR-010 + L2 research addendum
- L3: `docs/implementation/v0.3/l3/S001_admin-bootstrap.md`
- Pinned standard: `v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## Goal

Remove reusable insecure bootstrap credentials and make admin first-start/exposure behavior fail closed without leaking credentials.

## Dependencies / activation

- Product/scope prerequisite is satisfied by `docs/PRD-v0.3-SCOPE-AUTHORITY.md`.
- This pack remains PRE-FREEZE until #12/#25 close the overall Stage-2 architecture gate and the Task DAG is frozen/materialized.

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
- fresh initialization requires an explicit bootstrap secret under the selected v0.3 L3 contract;
- public/external bind cannot silently start with insecure/uninitialized bootstrap state;
- bootstrap secret is not rendered in unauthenticated HTML or written to normal logs/audit/evidence;
- existing authenticated admin/session/API/RBAC behavior remains regression-covered.

## Required gates

- focused auth/session/API tests;
- first-start/bind/config fail-closed integration tests;
- restart-after-initialization test;
- secret-leak negative assertions;
- required independent review before merge.

## Validation ownership

Concern-owned focused validation; version closure owns release-level security journeys.

## Review policy / risk

- Review: `required`
- Risk: `high`

## L3 / model routing

- L3: **READY** at `docs/implementation/v0.3/l3/S001_admin-bootstrap.md`.
- Strong/Web owns security semantics and negative oracle.
- Preferred implementation: bounded lower-cost/strong coding Builder after the JIT Execution Pack fixes exact files/tests.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution

- Merge target: `version/v0.3.0`
- JIT task branch and exact-base Execution Pack are created only after final DAG freeze and READY admission.
- Execution Pack may narrow repository mechanics; it may not redefine authentication semantics.