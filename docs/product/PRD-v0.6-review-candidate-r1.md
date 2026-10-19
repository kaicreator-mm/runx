# runx v0.6 — Replaceable Compute Efficiency & Integration

**Status:** R1 BOUNDED REPAIR CANDIDATE / FOR FRESH INDEPENDENT PRODUCT RE-REVIEW  
**Version target:** v0.6.0  
**Repository:** kaicreator-mm/runx  
**Program controller:** Issue #318  
**Product lanes:** #316, #305, #306, #317, #152  
**L1 artifact:** docs/product/L1-PRODUCT-EVIDENCE-v0.6-review-candidate-r1.md (bounded authority repair; R0 remains historical)
**R0 review finding authority:** Issue #324@6111828618 (P0=0 / P1=3 / P2=1; CHANGES_REQUIRED)
**R0 Product source:** docs/product/PRD-v0.6-review-candidate-r0.md (historical, no freeze inheritance)  
**Repository baseline:** main@6ede5192f7ed472c4c14b39f689ea736566f183f  
**ADS pin:** kaicreator-mm/ai-development-standard@b9461d48d902a2c7c00adff6746afc7a02a0ac3e  
**Product Freeze:** NOT GRANTED  
**Implementation Authorization:** NO

## 0. Product authority and stage

v0.6 is the user-approved next Product program after released v0.5 and the active v0.5.1 console/integration line. This candidate does not reopen v0.4/v0.5 or weaken current v0.5.1 gates.

The five lanes are one Product program because they share a single operational premise:

> runx Product identity, policy and durable state should survive replaceable compute, while mature storage/network/runtime/ingress mechanisms remain delegated behind bounded adapters.

This PRD freezes no architecture mechanism by its existence. NFSv4.1, Squid, Cloudflare Tunnel, Native/containerd and specific managed services are candidate mechanisms/defaults whose admission remains controlled by the explicit gates below.

## 1. Product promise

> Make runx cheaper and easier to integrate when workloads move across replaceable workers: expose one authorized API authority, reuse data and network locality safely, qualify efficient execution backends, and keep long-running Service endpoints stable without making ephemeral workers Product authority.

Short form:

> **Stable runx authority over replaceable compute, with measured locality and delegated infrastructure.**

## 2. Product users

Primary users are:

1. an operator running one or more runx Cells on cloud or private infrastructure;
2. developers/programs using HTTP/SDK-style integration;
3. LLM/Agent harnesses using MCP tools;
4. workloads/jobs/environments that need dependency/application/workspace locality;
5. service owners who need a stable authorized HTTP(S) endpoint.

The Product does not require end users to understand provider-specific runtime/storage/proxy/tunnel internals for normal operation.

## 3. Governing Product principles

### P1 — One Control Plane authority

MCP, HTTP, CLI and Admin consume the same runx command/query and authorization authority. No facade becomes a second scheduler, resource database or privilege boundary.

### P2 — Replaceable compute is not durable Product identity

Worker, VM, container or process identity is transient. Job, Environment, RuntimeRevision, Service, Exposure, StorageBinding and policy identities must not silently become owned by one runtime incarnation.

### P3 — Delegate commodity mechanisms

runx may use NFS, object storage, package proxies, registries, Squid, cloud images, container runtimes, Cloudflare Tunnel or other mature systems. runx owns Product policy, identity, admission, fencing, observability needed for decisions and truthful failure state.

### P4 — Capability differences stay visible

Docker, Native, containerd, local process, managed ingress and storage mechanisms are not assumed equivalent. A provider/backend must expose enough capability/currentness evidence for legal admission.

### P5 — Optimization cannot weaken correctness

Storage/network/runtime optimizations are disabled, refused or degraded when their authority/evidence is unavailable. They never manufacture READY, alter immutable identity, broaden tenant/network policy or authorize replay.

### P6 — Default optimization requires measured total-cost value

A default optimization must demonstrate an end-to-end benefit after storage, network, image, request, operational and reliability costs are counted. A local micro-benchmark or cache-hit percentage is insufficient.

### P7 — Existing predecessor contracts remain authoritative

v0.4/v0.5/v0.5.1 Job, Environment, RuntimeRevision, Lease/epoch/fencing, Network Gate, resource-reuse and auth semantics are reused rather than redefined.

**v0.5.1 single-effective-tenant deployment rule remains authoritative:** one effective tenant/security domain per runx deployment, no tenant switching, tenant provisioning or multi-customer SaaS promise in v0.6. Caller-supplied tenant values cannot create, select or authorize another effective tenant. Historical tenant fields persist only as compatibility and fail-closed provenance keys; a foreign/mismatched tenant is rejected, not admitted as a second tenant. Reopening multi-tenancy requires an explicit successor Product amendment.

## 4. Lane A — Integration API: MCP + bounded HTTP

### P0 requirements

A shared command/query authority SHALL expose a bounded HTTP API and MCP tools for the Product operations needed by v0.6 critical journeys.

Initial P0 operations are limited to evidence-backed runx resources such as:

- submit/observe/cancel bounded Job or execution;
- build/observe immutable RuntimeRevision/ApplicationRevision;
- inspect authorized Environment/Service/Exposure status;
- retrieve logs/artifact/status projections;
- terminate/release authorized workload resources.

Both surfaces SHALL preserve the same authenticated principal, server-derived single effective deployment tenant, role, idempotency/currentness, operation identity, audit and typed errors. Any tenant selector in HTTP/MCP payloads is untrusted compatibility input and SHALL NOT change the effective deployment security domain.

Docker-style resource/lifecycle naming MAY be used for familiarity. Full Docker Engine wire compatibility is not P0 unless separate evidence proves it materially improves adoption.

### Explicit unsupported surface

P0 SHALL return stable typed unsupported/denied results rather than silently emulating:

- docker.sock / host daemon control;
- arbitrary host paths or privileged mounts;
- NET_ADMIN or equivalent unbounded host privilege;
- Docker Compose;
- arbitrary provider/cloud credentials;
- resource operations that runx does not own.

## 5. Lane B — Storage: Cell-local Workspace + durable tiers

### P0 requirements

A Cell MAY provide a shared POSIX workspace/application layer through a bounded StorageBinding.

Product semantics SHALL distinguish:

- **authorization subject/domain:** authenticated caller principal and the runx deployment's single effective tenant/security domain, enforced by server-side policy;
- **stable Workspace identity and ownership:** a tenant-scoped Workspace resource with its own immutable/verified ownership facts, not a Job/Environment acting as an authentication principal;
- **attachment scope:** authorized Job or Environment references the Workspace for a bounded run, without becoming a separate Storage authorization root;
- **current writer authority:** active Lease/epoch/fencing controls which admitted execution may write, and old owners are rejected;
- approved shared RO application/assets;
- Worker-local scratch for high-IOPS/throwaway data;
- durable immutable L2 objects/checkpoints/artifacts.

The initial candidate mechanism is Cell-host SSD exported with NFSv4.1. The Product requirement is the semantics above, not NFS as universal authority.

A Worker SHALL become usable for a binding only after required mount, scope and RO/RW checks succeed. Arbitrary caller-controlled exports/paths are forbidden.

Worker replacement SHALL be able to reattach authorized Workspace state without silently changing ownership or exposing partial/uncommitted Product state.

### Deferred

- universal distributed filesystem;
- cross-Cell automatic workspace migration;
- hostile multi-tenant co-location based only on NFS AUTH_SYS/root_squash;
- container engine graph root on NFS by default;
- L3 archive in the execution critical path.

L3 archive remains optional rclone-first cold archive/restore after L1/L2 correctness.

## 6. Lane C — Network: protocol-specific locality + bounded general egress

### P0 requirements

runx SHALL maintain one effective Network policy/revision while using protocol-appropriate mechanisms.

Initial evidence-backed lanes:

- npm-compatible dependencies: existing runx relay/reuse path;
- PyPI/pip-compatible dependencies: existing runx relay/reuse path;
- OCI/BuildKit: registry/mirror/delegation preserving immutable digest/source authority;
- general HTTP/HTTPS: bounded forwarding/policy/observability, with Squid as the initial candidate.

Git, Maven/Gradle, Go and OS package mirrors MAY be added only when Product evidence demonstrates demand and a mature delegated mechanism.

BuildKit/builder traffic and Worker traffic SHALL both be accounted for where they materially consume dependencies.

Proxy/adaptor failure or fallback SHALL NOT widen egress class, source identity or tenant scope. Private NFS/OSS/provider endpoints require explicit private-route policy rather than generic proxy assumptions.

## 7. Lane D — Build/Compute: qualified image + Application Layer + execution policy

### P0 requirements

runx SHALL represent a qualified Cloud Runtime Image separately from tenant/application runtime identity. The existing **NodeImageRevision** remains the provider VM/Worker host-image authority; the existing immutable **RuntimeRevision** remains the authorized runtime identity for OCI workloads. Any **ApplicationRevision** is solely an immutable application-layer/source/artifact identity and SHALL NOT replace RuntimeRevision, NodeImageRevision, Job, Environment or Lease authority, nor own scheduling, execution or fencing. A qualified Native application-specific provider image must be scoped/pinned as an admitted image materialization without creating a third independent execution/runtime authority or activating a user's image globally. Exact representation and API mapping are L2 decisions.

A cloud image candidate is not qualified merely because provider CreateImage reports success. Qualification requires, at minimum, booting a fresh instance from the image and proving the required agent/runtime/dependency health under the target provider/region/architecture envelope.

Docker remains the baseline execution backend.

Native process execution MAY be selected only when the pinned workload/application plan is compatible and real evidence establishes functional/security/network/storage equivalence for that use case.

containerd/runc MAY be admitted as an optional backend only if measured benefit justifies its additional operational surface.

Backend choice and relevant image/application identities SHALL be pinned before execution side effects. Explicit unsupported Native/containerd requests fail typed; no silent backend switch after start.

Arbitrary Dockerfile semantics remain BuildKit/OCI authority. v0.6 does not create a general Dockerfile-to-VM translator.

## 8. Lane E — Service / Exposure / IngressProvider

### P0 requirements

v0.6 SHALL add first-class, long-running **Service identity, desired-state intent, service health and routing policy** plus Exposure lifecycle distinct from bounded Job presentation. **Service is NOT a second scheduler, runtime-incarnation allocator, or Job/Environment execution owner.** Any long-lived Service execution is materialized/admitted and replaced exclusively through existing runx **Job/Environment execution authority, Lease, epoch and fencing**. RuntimeRevision is an immutable referenced build/runtime input, not an alternate service scheduler.

Product relationship:

Existing Job/Environment + Lease/epoch/fencing execution authority (with immutable RuntimeRevision input)
→ stable Service desire/identity/health/routing
→ Exposure identity/policy
→ IngressProvider transport.

A Service may request/reconcile desired service state via existing authorized commands, but it SHALL NOT directly provision workers or mutate current execution ownership outside the existing Control Plane lifecycle. Exposure SHALL route only to a currently admitted Service execution owner and SHALL reject stale/unverified runtime incarnations. Service identity and Exposure identity remain independent from a transient Worker/runtime incarnation.

Initial P0 protocol scope is HTTP(S). Exposure policy SHALL distinguish at least private, authenticated and explicit public intent.

An Exposure SHALL report available only when the selected provider path is actually materialized and healthy enough for the Product contract. Provider/tunnel process existence alone is insufficient.

Cloudflare Tunnel is the first provider candidate because it can establish inbound reachability from outbound-only private/NAT workers. It SHALL remain behind an IngressProvider boundary and SHALL NOT become a mandatory runx dependency.

Provider credentials SHALL not be exposed to user workload command environments or committed evidence.

## 9. Cell model

A Cell is the bounded deployment locality in which Control, Network and Storage policy are composed.

A cloud Cell conventionally maps to a configured region/zone/VPC/subnet locality, but v0.6 SHALL NOT introduce a second Cell scheduler. Existing provider placement and runx scheduling remain authoritative.

Control Plane owns Job/Environment execution lifecycle, admission, Lease/epoch/fencing and stable Service desire/identity/health plus Exposure policy/lifecycle. Service and Exposure are Product projections/intent over **the same existing execution authority**, not parallel scheduling or runtime ownership.

Network Plane owns egress/ingress transport policy, protocol adapters and network observations.

Storage Plane owns Workspace/data placement, retention, tier migration and storage observations.

These are logical/code boundaries; separate processes or hosts are not required by Product.

## 10. Primary Critical Journeys

### CJ1 — Agent/program integration parity

An authorized principal performs build → run → logs/status → terminate through MCP and through HTTP.

Expected: same authoritative operation/resource identity, tenant, authorization, idempotency and terminal truth. Unsupported/unauthorized actions are typed and have zero privileged effect.

### CJ2 — Workspace survives Worker replacement

Worker A writes authorized private Workspace state and terminates. Worker B in the same admitted Cell reattaches the correct Workspace, sees approved shared RO application data and cannot access another owner or arbitrary export.

Expected: ownership/epoch/fencing preserved; incomplete writes are not promoted as committed durable state; storage outage is typed, not false READY.

### CJ3 — Protocol locality without resolver drift

Fresh Worker and builder consume intended npm/PyPI/OCI endpoints under one effective network revision.

Expected: immutable/source integrity unchanged, origin bytes measurably reduced where reuse exists, and proxy outage/fallback cannot escape Network policy.

### CJ4 — Qualified reusable Cloud Runtime Image

A runtime image is built/prepared once, scrubbed/quiesced, published, then a distinct fresh cloud instance boots from it and proves agent/runtime/dependency health.

Expected: immutable qualification identity and failure evidence; no promotion based only on image status.

### CJ5 — Runtime/storage equivalence matrix

For one pinned application/input, compare:

- Docker + Local;
- Docker + shared Workspace/Application;
- qualified Native + Local;
- qualified Native + shared Workspace/Application.

Expected: functional output parity where the backend is declared compatible; security/network/lease/fs behavior tested separately; unproven cells remain unsupported rather than inferred.

### CJ6 — Stable private-worker Service exposure

A Service runs on a Worker with no inbound public IP and is exposed through an authorized HTTP(S) Exposure.

Expected: stable Product endpoint identity, explicit visibility policy, replacement Worker route recovery, provider outage truth, no credential leak and no Network-policy bypass.

### CJ7 — Total-cost evidence

For every optimization proposed as a default, evidence includes relevant image/snapshot storage, Worker disk, Cell SSD/NFS, proxy/origin traffic, object requests, compute, launch latency and operational failure cost.

Expected: default only when total measured value is positive for the target profile.

### CJ8 — Disabled/provider-failure isolation

Disable or fail one optional Storage/Network/Ingress/backend mechanism.

Expected: unrelated Job/Environment functionality continues where its own requirements are satisfied; the affected feature fails/degrades truthfully and never silently widens authority.

## 11. Product acceptance gates

Before Product Freeze, the Product authority/reviewer must decide whether the PRD is sufficiently bounded despite remaining mechanism-level evidence.

The following Product decisions are frozen only in conditional form until evidence resolves them:

1. NFSv4.1 is the first Storage implementation candidate, not universal POSIX authority.
2. Squid is the first general egress candidate, not dependency resolver/cache authority.
3. Docker is baseline; Native/containerd are opt-in until qualification.
4. Cloudflare Tunnel is the first IngressProvider candidate, not a required dependency.
5. Docker wire compatibility is not P0 unless separately admitted.

The release SHALL NOT enable a conditional candidate by default without the real evidence named in L1 gates G-L1-B through G-L1-E.

## 12. Security and failure truth

v0.6 SHALL preserve:

- server-side principal/effective-deployment-tenant ownership checks at actual command/effect boundaries;
- one effective tenant/security domain per deployment inherited from v0.5.1: no caller tenant switching, multi-tenant provisioning or tenant-controlled rebind, with foreign lineage denied;
- separation of Workspace ownership, Job/Environment attachment, principal authorization and Lease/epoch writer currentness;
- no facade-level authorization substitution;
- Lease/epoch/fencing currentness across Worker replacement;
- immutable/verifiable revision/artifact identity;
- Network Gate behavior and hard-deny destinations;
- credential secrecy and reference/value separation;
- no public Exposure without explicit policy;
- no arbitrary NFS export/path injection;
- no backend fallback that changes isolation or permissions without a newly admitted plan;
- fail-closed behavior when required enforcement/readiness proof is unavailable.

Review/Validation evidence for one backend/provider does not transfer to another backend/provider without applicable compatibility evidence.

## 13. Product metrics

Metrics used for Product decisions SHOULD include:

- external artifact/body bytes and repeated bytes;
- Cell/private transfer bytes;
- total physical retained storage by layer;
- Worker minimum/peak disk;
- cold/warm READY latency;
- image bake/publish/boot time and storage;
- Workspace throughput/metadata latency and outage recovery;
- per-protocol proxy hit/verified byte/source attribution;
- Service endpoint availability/recovery time;
- total cost per representative workload/profile;
- typed failure/unsupported rates.

A default must not be justified by one local metric while total cost regresses.

## 14. Non-goals

v0.6 P0 does not include:

- a second scheduler/control plane;
- full Docker Engine daemon compatibility;
- Docker Compose;
- arbitrary host/container privilege;
- a universal distributed filesystem;
- universal POSIX-over-object storage;
- a universal dependency resolver/proxy;
- mandatory TLS interception;
- predictive package popularity/prefetch;
- automatic cross-Cell storage migration;
- general multi-cloud data broker;
- unqualified automatic Docker/Native/containerd fallback;
- hostile multi-tenant Native co-location;
- general Dockerfile-to-VM transpilation;
- Cloudflare-specific fields in generic Service/Exposure contracts;
- generic TCP Exposure unless separately evidenced/admitted;
- replacing canonical runx audit/evidence with external telemetry;
- FastDev archival through this Product authority.

## 15. Compatibility and predecessor non-interference

v0.6 SHALL be additive/successor Product work.

Released v0.4/v0.5 contracts/tags stay immutable. Active v0.5.1 completion is independent and must not be blocked or rewritten by v0.6 planning.

Existing Job/Environment/RuntimeRevision/Lease/resource-reuse/network/auth semantics are inputs to v0.6, not historical baggage to be casually replaced. In particular, v0.5.1's single-effective-tenant deployment semantics are carried forward; no new v0.6 MCP/HTTP/Service/Storage API may infer tenant selection or multi-customer tenancy from historical tenant keys. Service has no independent execution authority; ApplicationRevision has no independent runtime/host-image authority.

Any later architecture finding that contradicts this Product scope must use explicit Product thaw/amendment rather than silently narrowing a Frozen PRD.

## 16. Product-stage next gate

This **R1 bounded successor** addresses #324's exact R0 Product review findings: P1-01 Service is not an execution lifecycle owner (§§8–9); P1-02 single effective tenant inherited from v0.5.1 (P7/§§4, 12, 15); P1-03 Workspace principal vs ownership vs attachment vs Lease/epoch (§5); P2-01 ApplicationRevision non-authority (§7). L1 R0 and the other Product decisions/conditional mechanism gates are unchanged. R1 requires a **new genuinely Fresh Independent Product Re-Review at its own exact HEAD/tree/blob**. R0 review authority and its CHANGES_REQUIRED terminal do not transfer to R1.

The Fresh reviewer must challenge at least:

- whether five lanes form one coherent version rather than accidental bundling;
- duplicate authority risk across Control/Network/Storage and API facades;
- whether NFS/Native/Cloudflare/Squid are kept as mechanisms rather than Product authority;
- whether Product value is conditional on real cost/equivalence evidence strongly enough;
- whether MCP/HTTP semantics can share one authorization/idempotency authority;
- whether Service/Exposure is sufficiently distinct from Job/Environment;
- whether predecessor network/tenant/fencing/security is preserved;
- whether any P0 scope should be narrowed before Product Freeze.

A Product Review PASS does not itself freeze this PRD. Product Freeze requires an explicit Product-authority action bound to the exact reviewed subject.

## 17. R1 successor state

**PRODUCT_STAGE=R1_REVIEW_CANDIDATE**  
**PROGRAM_SCOPE=FIVE_LANES_USER_APPROVED**  
**L1_RECOMMENDATION=PROCEED_NARROW**  
**R0_PRODUCT_REVIEW=CHANGES_REQUIRED (#324@6111828618)**  
**R1_FRESH_PRODUCT_REREVIEW=REQUIRED**  
**PRODUCT_FREEZE=NOT_GRANTED**  
**L2=NOT_STARTED**  
**TASK_DAG=NOT_STARTED**  
**IMPLEMENTATION_AUTHORIZATION=NO**  
**V0_5_1_INTERFERENCE=FORBIDDEN**
