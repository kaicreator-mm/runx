# Task Pack — I001 Reproducible Alpine worker image

Status: **PRE-FREEZE / PLANNED**

## Identity
- Task ID: `I001`
- Version: `v0.3`
- Lane: `image-platform`
- Integration target: `version/v0.3.0`
- Planning checkpoint: `adfe6901d16586ff7c61fc717699c503f9e2aef2`
- Authorities: `docs/TASK-DAG-v0.3.md`, ADR-008, production-learning Issues #1/#4/#5/#8

## Goal
Make the Alpine UEFI worker-image provenance and bootstrap path reproducible, traceable and fail-fast while preserving the current TS agent direction.

## Dependencies / activation
- #11 must not replace the current worker-image/runtime scope.

## Allowed write set
- image build/provenance scripts and manifests;
- bootstrap/service validation directly owned by image creation;
- image-focused tests/docs.

## Forbidden scope
- NodeImage registry durability owned by D002;
- language rewrite of node-agent;
- generalized snapshot/microVM work;
- provider networking redesign.

## Acceptance
- exact base image/build inputs and resulting revision are recorded;
- build/bootstrap scripts fail fast on invalid prerequisites;
- root/SSH/agent service assumptions are tested;
- no-public-IP/private worker assumptions remain valid;
- produced revision is traceable from deployment evidence.

## Required gates
- shell/static/build checks;
- deterministic bootstrap validation;
- real Aliyun boot smoke before release if candidate image changes;
- independent review required when the release candidate's image behavior changes, otherwise recommended.

## Validation ownership
Concern owns build/bootstrap evidence; closure owns real-provider image boot tuple.

## Review policy / risk
- Review: `recommended` by default; elevate to `required` when image behavior changes release candidate semantics.
- Risk: `high`

## L3 / model routing
- L3: `NOT_APPLICABLE` for mechanical provenance hardening; **REQUIRED** if bootstrap/runtime semantics are changed.
- Preferred executor: Local Builder / lower-cost coding model for scripts/tests after exact-base Execution Pack.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- JIT branch + Execution Pack at READY.
