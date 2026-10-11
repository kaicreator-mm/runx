# runx v0.6 — L1 Product Evidence Review Candidate R1

**Status:** R1 SUCCESSOR REVIEW CANDIDATE / AUTHORITY-BOUNDARY REPAIR  
**Program authority:** Issue #318  
**Product lanes:** #316 API/MCP · #305 Storage · #306 Network · #317 Build/Compute · #152 Service Exposure  
**Repository baseline:** main@6ede5192f7ed472c4c14b39f689ea736566f183f  
**Released evidence reused:** v0.4.0@89f9331149e04836a584bbb1d52fcdbe30e05699; v0.5.0@506b26ec5b93884191d6f8a0370c00b6c28d5bd7  
**v0.5.1 successor Product authority reused:** #247 Product Amendment Freeze; current implementation evidence through version/v0.5.1@7d3e3e8fd2e632367c4ff5db7a92a576d4992c1d  
**ADS pin:** kaicreator-mm/ai-development-standard@b9461d48d902a2c7c00adff6746afc7a02a0ac3e  
**R0 Fresh Product Review:** Issue #324 (`CHANGES_REQUIRED`, P1×3 + P2×1)  
**Product Freeze:** NOT GRANTED

## 0. Evidence selection and authority

This document follows current ADS Stage-1 semantics: L1 is a Product evidence step, not a mandatory external-research ceremony. Existing released code, real-host evidence, incidents and already-completed bounded research are reused before requesting new experiments.

Research selection: existing repository and real-host evidence is selected; bounded external research is selected only where it changes a Product decision; duplicate Architecture demos are not selected. Real-provider, cost and security oracles remain explicit acceptance gates.

Primary durable inputs are #318, released v0.5 Product/measurement evidence, #319, research #13–#24, the five lane issues, and v0.4/v0.5/v0.5.1 implementation/validation evidence.

The five lanes are already user-approved version scope. L1 therefore tests and narrows shape, value and acceptance boundaries; it does not re-litigate whether v0.6 exists.

R1 is a bounded successor to the exact R0 reviewed in #324. It preserves all five lanes and mechanism gates while closing four authority ambiguities only:

1. **Service is not a second execution lifecycle authority.** Service is stable service identity/desire/health/routing policy over execution materialized by the existing Job/Environment + Lease/epoch/fencing authority. RuntimeRevision is immutable input, not an alternate scheduler.
2. **v0.5.1 single-effective-tenant authority carries forward.** One deployment has one effective tenant/security domain. Caller body/query/tool inputs cannot select or manufacture another active tenant. Foreign/mismatched tenant records remain fail-closed compatibility/security fixtures, not supported multi-tenant behavior.
3. **Workspace authorization and resource ownership are separate.** Deployment principal/role authorizes; Workspace has stable identity/owner scope; Job/Environment scopes attachment; Lease/epoch/fencing owns current writer authority.
4. **ApplicationRevision/Cloud Runtime Image are non-authority identities.** ApplicationRevision is an immutable application-layer/artifact identity only; it does not replace RuntimeRevision, NodeImageRevision, Job or Environment. A provider Cloud Runtime Image is qualification/materialization aligned with existing node-image authority, not a third general runtime authority.

## 1. Cross-lane problem evidence

runx can already build and execute workloads, provision cloud workers, persist RuntimeRevision/Environment state and enforce bounded execution/network authority. Remaining operational friction clusters around five adjacent Jobs:

1. **Integration/API:** agents and programs need a stable typed way to invoke the same runx authorities without coupling to Admin UI internals or a privileged host Docker daemon.
2. **Storage locality:** replacement workers repeatedly rematerialize source/application/workspace data; worker-local disks disappear with capacity and are a poor authority for persistent workspace state.
3. **Network locality:** dependency ecosystems have different resolution/integrity semantics, while cold workers repeatedly pay origin network cost; one generic HTTP cache cannot safely represent all protocols.
4. **Build/Compute efficiency:** stable OS/tooling setup and application materialization are repeatedly reconstructed; Docker is a proven baseline but may not always be the cheapest qualified execution form.
5. **Service exposure:** a long-running runx-managed service behind NAT/private subnets needs a stable authorized endpoint that is not owned by one ephemeral worker.

These are related because all concern materializing authorized Product state onto replaceable compute, but they remain separate authorities. v0.6 must not solve them by inventing a second scheduler, universal filesystem, universal proxy or Docker-daemon clone.

## 2. User workflow evidence

The common target workflow is:

authorized principal / agent / program → declare or select immutable build/runtime/application intent → runx admits tenant/policy/cost/security → materialize on qualified replaceable capacity → attach authorized storage/network/service capabilities → observe status/failure truth → replace/recover/release without losing Product identity.

Current workarounds are fragmented: CLI/Admin-specific calls, worker-local files or explicit object uploads, per-tool origin/proxy settings, repeated bootstrap/image work, and public-IP/NAT/operator reverse proxy for services.

The Product opportunity is to compose mature mechanisms behind runx-owned identity and policy, not to replace those mechanisms.

## 3. Lane A — MCP tools + Docker-style API (#316)

### Evidence

v0.4/v0.5.1 already provide authoritative Job/Environment/RuntimeRevision/ApplicationGateway/Admin operations, typed identity, idempotency and RBAC/tenant rules. The missing Product surface is primarily an integration facade, not a new execution authority. Agent ecosystem evidence from #23 also supports Agent/Harness != Execution Fabric.

### Alternatives and counter-evidence

CLI/Admin only has low scope but weak program/agent integration. Full Docker Engine compatibility is familiar but imports a very large API and host-daemon semantics runx does not own. MCP-only helps agents but is insufficient as a general program/SDK surface.

No evidence requires Docker Compose, raw host mounts, privileged containers or docker.sock.

**L1 disposition: PROCEED_NARROW.** P0 is a shared authorized command/query authority exposed through MCP and HTTP. Docker-like naming/lifecycle is ergonomic, not an authority claim. The facade inherits the v0.5.1 single-effective-tenant deployment model: no tenant selector, no caller-controlled tenant authority, and mismatched historical tenant inputs fail closed.

## 4. Lane B — Cell Storage Plane / NFS Workspace (#305)

### Evidence

v0.5 measured replacement-worker locality as the meaningful reuse gap while same-worker native caches already solve most warm artifact transfer. Existing Environment/Checkpoint logic proves durable state must survive replaceable workers.

NFSv4.1 is mature commodity machinery for same-Cell POSIX sharing; existing runx object storage/checkpoint/reuse covers immutable L2-style objects. This supports a small WorkspaceBinding seam, not a new distributed filesystem.

### Alternatives and counter-evidence

Worker-local disk is simple but disappears with replacement. Object storage is durable but poor for POSIX workspace semantics. General CephFS/JuiceFS/storage-fabric scope is much larger than current evidence justifies. VirtioFS is not a normal cross-ECS/CVM solution.

NFS can underperform local scratch for metadata/small-file/high-IOPS workloads; outage becomes a new dependency; AUTH_SYS/root_squash is not hostile multi-tenant isolation. Docker/containerd graph roots over NFS are not a default.

**L1 disposition: PROCEED_NARROW.** P0 is private RW workspace plus approved shared RO application/assets inside one trusted Cell, with local scratch retained and L2 durability preserved. Authorization principal/security-domain identity, Workspace identity, Job/Environment attachment scope, and Lease/epoch current-writer authority remain distinct.

## 5. Lane C — Protocol-specific Network Plane (#306)

### Evidence

Released v0.5 proved OCI/npm/PyPI shared-reuse semantics and that native resolver/build authority must remain intact. Existing relays, Network Gate, classifier/accounting and reuse policy are reusable.

Different protocols have incompatible metadata, auth and integrity rules. HTTPS CONNECT does not make dependency bodies safely cacheable. This directly rejects a universal cache/proxy.

### Alternatives and counter-evidence

Squid is useful for controlled forwarding/audit but insufficient as protocol authority. A custom universal dependency gateway duplicates mature ecosystems. Protocol-specific mature adapters plus bounded general egress proxy best fit existing authority.

npm/PyPI/OCI are already evidenced. Maven/Go/OS/Git variants should be admitted only by demand/evidence. General proxy fallback must never widen Network Gate policy. Private NFS/OSS routes are not HTTP proxy traffic.

**L1 disposition: PROCEED_NARROW.** P0 keeps one runx network policy/effective revision while delegating protocol details to existing relays or mature services.

## 6. Lane D — Cloud Runtime Image + Application Layer + execution policy (#317)

### Evidence

runx already builds OCI RuntimeRevision through BuildKit and has real Aliyun/Tencent worker image/provisioning paths. Historical incidents #1–#10 show image/bootstrap details materially affect correctness: SSH account state, Docker storage backend, snapshot quiescence, provider boot semantics and user-data behavior cannot be inferred from image-creation success.

### Alternatives and counter-evidence

Docker remains the proven portable baseline. Native process on a dedicated VM may reduce overhead but only when ABI/isolation/network/storage semantics are qualified. containerd/runc may be useful but benefits must be measured. Arbitrary Dockerfile semantics remain BuildKit authority; Dockerfile-to-VM transpilation is not a Product goal.

No evidence supports automatic backend switching, unproven multi-tenant Native co-location, or treating an OCI image as a bootable VM image. A cloud image marked AVAILABLE is not qualification proof.

**L1 disposition: PROCEED_WITH_GATE.** Docker stays baseline; Native/containerd are optional execution policies admitted only after real equivalence and total-cost evidence. Any ApplicationRevision is only immutable application-layer/artifact identity; Cloud Runtime Image qualification stays aligned with existing NodeImageRevision/provider image authority rather than creating a new Runtime authority.

## 7. Lane E — Service / Exposure / IngressProvider (#152)

### Evidence

runx already operates private/NAT workers and historical deployment used internal VPC paths plus controlled proxying rather than public IP per worker. A long-running Service therefore has a credible need for stable exposure across worker replacement.

#319 confirms Cloudflare Tunnel/Access/DNS are plausible low-cost first-provider candidates, but no provider is yet Product-authoritative.

### Alternatives and counter-evidence

Public IP per worker is simple but makes endpoint identity follow ephemeral compute. Operator reverse proxy reduces vendor lock-in but shifts lifecycle/HA to operators. Cloud load balancers vary by provider/cost. Cloudflare Tunnel works from private networks but introduces vendor availability, credential and DNS dependencies.

Not every runx workload is a Service. Generic TCP P0 is unproven. Cloudflare must not become a core dependency. Tunnel-process existence is not endpoint-health proof.

**L1 disposition: PROCEED_NARROW.** P0 targets HTTP(S), explicit private/authenticated/public policy, stable Exposure identity and truthful provider health; Cloudflare Tunnel is the first provider to evaluate behind a provider-neutral boundary. Service does not allocate/replace runtime independently: its execution owner must be a currently admitted Job/Environment execution under existing Lease/epoch/fencing authority, and Exposure may route only to that current owner.

## 8. Cross-lane Product shape

The strongest shared shape is:

Control Plane authority
- Integration Facades: MCP / HTTP
- Storage policy/bindings → delegated storage mechanisms
- Network policy/revision → protocol/general adapters
- Build/Execution policy → qualified runtime/image backends
- Service/Exposure policy → IngressProvider adapters

runx owns identity, authorization within the one effective deployment security domain, idempotency/currentness/fencing, desired Product lifecycle, admission, policy revision and failure truth. Existing Job/Environment execution lifecycle remains singular; Service/Exposure/Workspace/Application identities cannot independently become scheduler, authentication or runtime authority. Commodity/provider mechanisms own bounded implementation details.

## 9. Counter-evidence that constrains the whole version

v0.6 must narrow or partially defer when evidence shows:

1. NFS total cost/latency/reliability is worse than worker-local plus existing object/checkpoint paths.
2. Protocol proxies do not materially reduce external bytes after native caches are counted.
3. Native/containerd does not beat Docker on end-to-end cost or cannot satisfy equivalent security/network/storage gates.
4. Docker wire compatibility is not needed by real consumers; then keep a runx-native HTTP resource API only.
5. Service exposure frequency is low or operator reverse proxy/public-IP already solves the workflow with lower complexity.
6. Managed-service free-tier, cloud egress, data residency or availability removes the assumed advantage.
7. Cross-lane integration creates duplicate authority or weakens predecessor identity/security semantics.

These are legitimate narrowing outcomes, not failures.

## 10. Explicit validation gates

**G-L1-A API consumer proof:** a real MCP agent and normal HTTP client complete the same authorized build/run/log/terminate journey with identical operation identity, tenant and failure semantics.

**G-L1-B Storage proof:** on a real Cell/provider tuple, two workers demonstrate private RW workspace continuity and shared RO application/assets with correct fencing; measure NFS throughput/metadata latency, worker disk reduction and outage behavior.

**G-L1-C Network proof:** fresh Worker and BuildKit paths actually use intended npm/PyPI/OCI/general endpoints; measure origin bytes and prove outage/fallback cannot bypass policy.

**G-L1-D Build/Compute proof:** a qualified cloud image boots as a new instance and proves dependency/agent/runtime health; compare Docker+Local, Docker+NFS, Native+Local and Native+NFS for functional, security and total-cost equivalence.

**G-L1-E Exposure proof:** a worker with no inbound public IP exposes an authorized HTTP(S) Service through the selected provider, preserves endpoint identity across runtime replacement, and reports provider/tunnel outage truthfully.

Where a gate decides whether a feature should exist or be P0, it must resolve before Product Freeze or the PRD must keep the choice conditional. Mechanism-level qualification may remain a post-Freeze L2/implementation gate.

## 11. Success metrics

v0.6 success is not more components. The release must show:

- lower duplicated external bytes and/or smaller replaceable-worker footprint without hidden storage amplification;
- stable authorized API semantics across MCP/HTTP;
- replaceable compute without losing authorized workspace/service identity;
- no weaker network/tenant/fencing truth than predecessor releases;
- a measured total-cost win for every optimization enabled by default;
- truthful typed unsupported/degraded behavior when a lane/provider/backend is unavailable.

No universal savings percentage is claimed.

## 12. R1 review relevance

R0 #324 found P0=0, P1=3, P2=1. R1 changes only the four authority-sensitive points above. No new broad Product research is required; a fresh exact-subject Product re-review must verify the repair before Product Freeze.

## 13. L1 recommendation

**PROGRAM_RECOMMENDATION=PROCEED_NARROW**  
**LANE_A_API_MCP=PROCEED_NARROW**  
**LANE_B_STORAGE=PROCEED_NARROW**  
**LANE_C_NETWORK=PROCEED_NARROW**  
**LANE_D_BUILD_COMPUTE=PROCEED_WITH_GATE**  
**LANE_E_SERVICE_EXPOSURE=PROCEED_NARROW**  
**NEW_PRODUCT_RESEARCH_ISSUES_REQUIRED=NO**  
**FRESH_PRODUCT_REVIEW_REQUIRED=YES**  
**PRODUCT_FREEZE=NO**  
**L2=NO**  
**IMPLEMENTATION=NO**

Decision relevance: this evidence supports a Draft PRD that freezes authority boundaries and bounded critical journeys while keeping mechanism/default choices conditional on explicit real-provider, cost and equivalence evidence.
