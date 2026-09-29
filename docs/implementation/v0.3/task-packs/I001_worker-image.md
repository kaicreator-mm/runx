# Task Pack — I001 Reproducible Alpine worker image

Status: **PRE-FREEZE / PLANNED**

## Identity
- Task ID: `I001`
- Version: `v0.3`
- Lane: `image-platform`
- Integration target: `version/v0.3.0`
- Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- Architecture: ADR-008
- L3: `docs/implementation/v0.3/l3/I001_worker-image.md`
- Production-learning inputs: Issues #1/#4/#5/#8

## Goal
Make the Alpine UEFI worker-image provenance and bootstrap path reproducible, traceable and fail-fast while preserving the current worker/agent architecture.

## Dependencies / activation
- Product/scope prerequisite is satisfied.
- This pack remains PRE-FREEZE until the overall Task DAG is frozen/materialized.
- No architecture dependency on #12/#25 unless implementation changes network/execution semantics, which is forbidden here.

## Allowed write set
- image build/provenance scripts and manifests;
- bootstrap/service validation directly owned by image creation;
- image-focused tests/docs.

## Forbidden scope
- NodeImage registry durability owned by D002;
- language rewrite of node-agent;
- generalized snapshot/microVM work;
- provider/network architecture redesign;
- changing break-glass security authority under a provenance Task.

## Acceptance
- official Alpine UEFI base remains the frozen boot direction;
- exact base image URL/version and trusted checksum are verified before mutation;
- build manifest binds source SHA/script digest/tool versions/base digest/output digest/provider image/NodeImage revision;
- build/bootstrap scripts fail fast on invalid prerequisites or rendered syntax;
- root public-key authentication, authorized_keys integrity, DHCP, OpenRC services and pinned toolchain assumptions are tested;
- no-public-IP/private worker assumptions remain valid;
- produced revision is traceable from deployment evidence;
- cloud `Running` state alone is never treated as bootstrap PASS.

## Required gates
- shell/static/build checks including rendered script syntax;
- base checksum and manifest validation;
- deterministic rootfs/bootstrap assertions;
- `qemu-img` output checks;
- real Aliyun boot smoke before release if candidate image bytes/boot/bootstrap behavior change;
- independent review required when release image behavior/security semantics change, otherwise recommended.

## Validation ownership
Concern owns build/provenance/bootstrap evidence; closure owns real-provider image boot tuple.

## Review policy / risk
- Review: `recommended` by default; elevate to `required` when image behavior changes release candidate semantics.
- Risk: `high`

## L3 / model routing
- Compact L3: **READY** at `docs/implementation/v0.3/l3/I001_worker-image.md`.
- Preferred executor: Local/lower-cost Builder with `F1_BOUNDED_IMPLEMENTATION` after JIT Execution Pack binds exact checksum source, scripts and smoke commands.
- Base OS/boot architecture/worker isolation/agent-language changes are `F3_ARCHITECTURE_REQUIRED` and forbidden under this Task.

## Merge / execution
- Merge target: `version/v0.3.0`
- JIT branch + Execution Pack only after final DAG freeze and READY admission.