# runx v0.6 — Five-Lane Product Freeze Record

Status: **FROZEN PRODUCT AUTHORITY**  
Version target: `v0.6.0`  
Date: 2026-10-12  
Program controller: Issue `#318`  
Product Freeze gate: Issue `#327`  
Source Draft Product PR: `#323` (`product/v0.6-five-lane-r0`)  
Pinned standard: `kaicreator-mm/ai-development-standard@b9461d48d902a2c7c00adff6746afc7a02a0ac3e`

## 1. Frozen Product authority

This record promotes the exact independently reviewed v0.6 R1 Product objects to Frozen Product Authority. It is a governance promotion only and does not rewrite, broaden or reinterpret the reviewed Product semantics.

```ini
REVIEWED_R1_HEAD=44177f46095fd3e15a7bcfa2279e98aeb7becf04
REVIEWED_R1_TREE=aee71911367b9d6e3509c790a8e812f1c98a69a6
FROZEN_PRD_PATH=docs/product/PRD-v0.6-review-candidate-r1.md
FROZEN_PRD_BLOB=c389060c964b038c63281e7621a1badefbefe9b9
FROZEN_L1_PATH=docs/product/L1-PRODUCT-EVIDENCE-v0.6-review-candidate-r1.md
FROZEN_L1_BLOB=c613ac8e03e56b873caeb0a947471b72092b34d8
R0_PRODUCT_REVIEW=#324@6111828618
R0_PRODUCT_REVIEW_RESULT=CHANGES_REQUIRED
FRESH_R1_PRODUCT_REVIEW=#325@6112148279
FRESH_R1_PRODUCT_REVIEW_RESULT=PASS_FOR_FREEZE_DECISION
P0=0
P1=0
P2=0
P3=0
P1_01=CLOSED
P1_02=CLOSED
P1_03=CLOSED
P2_01=CLOSED
```

The branch name is provenance only. Frozen authority resolves to the exact reviewed commit/tree/blob identities above, never to a moving branch tip.

The reviewed PRD and L1 blobs are intentionally not edited merely to change their review-candidate headers or status. Editing either independently reviewed object would create a successor object not covered by #325.

Downstream L2 Architecture Evidence MUST bind to this exact Frozen Product authority unless an explicit Product amendment/reopen supersedes it.

## 2. Review and evidence chain

The Product Freeze gate rechecked the live review subject before materialization:

- Program `#318` — user-approved v0.6 five-lane scope;
- R0 review `#324@6111828618` — `CHANGES_REQUIRED`, P1=3 / P2=1;
- R1 exact-subject review `#325@6112148279` — `PASS_FOR_FREEZE_DECISION`;
- reviewed PR `#323` exact HEAD `44177f46095fd3e15a7bcfa2279e98aeb7becf04`;
- reviewed tree `aee71911367b9d6e3509c790a8e812f1c98a69a6`;
- exact PRD/L1 blobs pinned in §1;
- v0.5.1 single-effective-tenant successor authority `#247`.

#325 independently closed all four R0 findings and found no remaining Product-stage P0/P1/P2/P3 findings.

## 3. Frozen Product promise

The exact R1 PRD remains authoritative. The frozen Product promise is to make runx cheaper and easier to integrate across replaceable compute while preserving one runx-owned authority for identity, admission, lifecycle, authorization, fencing and failure truth.

The version is one coherent five-lane Product program:

1. **Integration API** — MCP tools plus bounded Docker-style HTTP semantics over the same Control Plane command/query authority.
2. **Storage optimization** — bounded Cell-local shared Application/Workspace capability plus durable tiers without creating a universal Storage Fabric.
3. **Network optimization** — protocol-specific dependency locality and bounded general egress without creating a universal resolver/proxy authority.
4. **Build/Compute optimization** — qualified Cloud Runtime Image + Application Layer + Execution Policy with Docker as proven baseline and Native/containerd conditional on qualification.
5. **Service Exposure** — stable Service/Exposure identity and provider-neutral ingress over existing execution authority.

These lanes compose around replaceable compute but remain separate authorities.

## 4. Frozen authority boundaries

The following Product boundaries are frozen:

1. **One Control Plane authority.** MCP, HTTP, Admin and CLI are facades over the same principal/role/idempotency/currentness/operation/audit truth. No second scheduler, daemon authority or privileged `docker.sock` gateway is admitted.
2. **Single effective tenant/security domain per deployment.** Caller-supplied tenant fields cannot create, select or authorize another effective tenant. Historical tenant fields are compatibility/fail-closed provenance only. Reopening multi-tenancy requires Product amendment.
3. **Service is not execution authority.** Service owns stable desire/identity/health/routing intent over execution materialized by existing Job/Environment + Lease/epoch/fencing authority. RuntimeRevision is immutable input only. Exposure may route only to a current admitted execution owner.
4. **Workspace authorities remain separated.** Principal/security-domain authorization, stable Workspace ownership, Job/Environment attachment scope and current writer Lease/epoch/fencing are distinct. Storage does not gain an independent authorization root.
5. **ApplicationRevision is non-authoritative for execution.** It is immutable application-layer/source/artifact identity only and does not replace RuntimeRevision, NodeImageRevision, Job, Environment or Lease authority.
6. **Provider Cloud Runtime Image is bounded materialization/qualification.** It does not create a third generic runtime identity or globally activate a user's image.
7. **Replaceable compute is not durable Product identity.** Worker/VM/container/process incarnation remains transient.
8. **Predecessor security and lifecycle truth remain authoritative.** v0.4/v0.5/v0.5.1 Job, Environment, RuntimeRevision, Lease/epoch/fencing, Network Gate, reuse and auth semantics are inputs, not silently replaced.

## 5. Conditional mechanisms and defaults

The Product Freeze does **not** promote candidate mechanisms into unconditional Product authority.

The following remain conditional mechanisms/default candidates subject to the exact PRD/L1 gates:

- NFSv4.1 for Cell-local shared Application/Workspace;
- protocol-specific npm/PyPI/OCI/Git/etc proxy or mirror mechanisms;
- Squid for bounded general HTTP(S) egress;
- Native execution;
- containerd/runc;
- Cloudflare Tunnel as an initial IngressProvider candidate;
- provider-specific Cloud Runtime Image production.

A candidate may become a release default only after the required real-provider, functional-equivalence, security, failure-recovery and **total-cost** evidence. Free-tier availability, local micro-benchmarks, cache-hit percentage, image AVAILABLE status or tunnel-process existence are not sufficient qualification evidence.

Unproven combinations remain unsupported/conditional rather than inferred equivalent.

## 6. Frozen critical Product gates

The following evidence gates remain binding downstream:

- same authoritative MCP/HTTP operation and authorization semantics;
- real Cell/provider Workspace continuity and fencing behavior;
- protocol locality without provenance/integrity/network-policy drift;
- Cloud Runtime Image fresh-instance boot and health qualification;
- Docker/Native × Local/shared-storage equivalence where a backend is declared compatible;
- Service Exposure from private workers with explicit visibility policy and truthful provider health;
- total measured cost across image/snapshot, worker disk, shared storage, network, object requests, compute and failure/operational cost;
- failure truth and non-interference with v0.5.1.

A Product Freeze does not claim any of these release/implementation validations already passed.

## 7. Explicit exclusions and non-goals

This Freeze does not admit:

- a second scheduler or execution lifecycle authority;
- full Docker Engine daemon compatibility;
- Docker Compose;
- arbitrary host/container privilege or raw host mounts;
- a universal distributed filesystem or POSIX-over-object abstraction;
- a universal dependency resolver/proxy;
- mandatory TLS interception;
- predictive dependency popularity/prefetch as Product authority;
- automatic cross-Cell storage migration;
- general multi-cloud data brokering;
- unqualified Docker/Native/containerd fallback;
- hostile multi-tenant Native co-location;
- general Dockerfile-to-VM transpilation;
- Cloudflare-specific fields in generic Service/Exposure contracts;
- generic TCP Exposure without separate evidence/admission;
- replacement of canonical runx audit/evidence by external telemetry;
- implementation, Task DAG, Release Qualification or tag authority.

## 8. Gate transition

A successful freeze establishes only:

```ini
PRODUCT_STAGE=STAGE_1_COMPLETE
PRD_STATE=FROZEN
PRODUCT_AUTHORITY_COMMIT=44177f46095fd3e15a7bcfa2279e98aeb7becf04
PRODUCT_AUTHORITY_TREE=aee71911367b9d6e3509c790a8e812f1c98a69a6
PRODUCT_AUTHORITY_PRD_BLOB=c389060c964b038c63281e7621a1badefbefe9b9
PRODUCT_AUTHORITY_L1_BLOB=c613ac8e03e56b873caeb0a947471b72092b34d8
PRODUCT_REVIEW_R1=PASS_FOR_FREEZE_DECISION
L1_STATE=PASS
L2_STATE=READY_TO_START
TASK_DAG_STATE=NOT_STARTED
IMPLEMENTATION_AUTHORIZATION=NO
MERGE_AUTHORIZATION=NO
RELEASE_QUALIFIED=NO
```

The next authorized stage is L2 Architecture Evidence bound to this exact Frozen Product authority. Product Freeze does not authorize Task DAG materialization, implementation, production-code merge or Release Qualification.

## 9. Amendment and reopen rule

Any later material Product-semantic change requires explicit Product amendment/reopen and affected independent review before downstream authority may rely on a successor.

This includes, without limitation:

- reopening multi-tenancy;
- making Service an independent scheduler/execution owner;
- changing Workspace authorization ownership boundaries;
- promoting ApplicationRevision/provider image into runtime authority;
- promoting a conditional mechanism/provider to unconditional Product authority without required evidence;
- widening generic Docker compatibility or privilege;
- weakening real-provider/equivalence/security/total-cost gates;
- removing predecessor non-interference.

Silent PRD/L1 edits, moving branch tips, L2 decisions or implementation choices do not amend this Frozen Product Authority.
