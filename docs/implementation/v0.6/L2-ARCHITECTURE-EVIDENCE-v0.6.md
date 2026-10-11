# runx v0.6 — L2 Architecture Evidence (review candidate R0)

**Status: L2 REVIEW CANDIDATE / NOT FROZEN / NO IMPLEMENTATION AUTHORIZATION**  
**Program:** #318 · **L2 Controller:** #328 · **Product Freeze:** #327 PASS  
**Source baseline:** architecture/v0.6-five-lane-l2 from Freeze successor commit 6b8fb3733e6bb289a9ed33d1cd0fbf1c49b32959  
**Frozen Product:** reviewed HEAD 44177f46095fd3e15a7bcfa2279e98aeb7becf04 / tree aee71911367b9d6e3509c790a8e812f1c98a69a6  
**Frozen PRD:** docs/product/PRD-v0.6-review-candidate-r1.md / blob c389060c964b038c63281e7621a1badefbefe9b9  
**Frozen L1:** docs/product/L1-PRODUCT-EVIDENCE-v0.6-review-candidate-r1.md / blob c613ac8e03e56b873caeb0a947471b72092b34d8  
**Selected standard:** ai-development-standard@b9461d48d902a2c7c00adff6746afc7a02a0ac3e  
**Scope:** #316 API · #305 Storage · #306 Network · #317 Build/Compute · #152 Service/Exposure  
**Reuse posture:** source-audited, design only. No actual Cloud/NFS/Native/rclone/tunnel execution or equivalence PASS is claimed.

## 1. Problem, decision and constraints

Implement the Frozen Product promise: stable runx policy/identity, lower total cost and an integration/ingress surface around **replaceable** Workers. Preserve v0.4 immutable OCI RuntimeRevision + Job/Environment, v0.5 shared verified reuse, v0.5.1 single-effective-tenant deployment and security successor, Lease/epoch/fencing, network restrictions and release/Checkpoint invariants.

**L2 decision D-01:** use ONE existing Control Plane as command, lifecycle, authorization, currentness and SQLite transactional authority. Add only bounded product records/ports for Workspace, Network profile, image qualification, immutable Application layer and Service/Exposure; plug in mature NFS, package relays, Squid, rclone and Tunnel mechanics. No alternate Scheduler, generic storage fabric, Docker API daemon clone, monolithic universal dependency proxy or app/container identity merger. Logical Control/Network/Storage are not required to be separate processes.

Conditional first choices: Docker as baseline, Cell private NFSv4.1 as optional shared filesystem, Squid as optional forwarding proxy, Native only dedicated VM under explicit eligibility, containerd only after equivalent gate/cost evidence, Cloudflare Tunnel as first IngressProvider candidate. All remain OFF/UNSUPPORTED when required tests/real-provider facts are absent.

## 2. Exact source reuse audit and disposition

Source paths below were inspected at Freeze-successor commit 6b8fb3733e6bb289a9ed33d1cd0fbf1c49b32959. The fact an interface exists is NOT proof it is sufficient for an added v0.6 guarantee.

| Existing file/contract | Current source fact | v0.6 ownership/adoption |
|---|---|---|
| packages/contracts/src/application-api.ts + control-plane/src/application-gateway.ts | typed Principal/Role/actions, HMAC assertion, signed incoming route binding, tenant scoping; **legacy deriveApplicationTenant permits selected admin cross-tenant** | Reuse signed transport/typed error and object authorization **only after deployment-effective-tenant guard**; the legacy selection facility is not a v0.6 admission route |
| packages/admin/src/application-api.ts, admin/src/server.ts, admin/src/ui/menu.ts | API002 transport, SSR Admin and shared UiModule registration | Reuse one API command/projection backend and existing authenticated SSR modules. No new Admin server or direct NFS/worker daemon endpoint |
| control-plane/src/{jobs.ts,environments.ts,leases.ts,allocation.ts,scheduler.ts,agent-gateway.ts} + contracts/src/{job.ts,environment.ts,lease.ts} | Job/Environment lifecycle, provider acquire, assignment, lease epoch, owner/idempotency fencing | SOLE execution admission/allocation/ownership; added Service and Workspace only consume exact owner proof; never duplicate state machines |
| control-plane/src/{checkpoint-save.ts,release-orchestration.ts,resume-orchestration.ts} + storage/src/checkpoints.ts | checkpoint staged immutable object upload, readback hash/size proof and fenced metadata Tx2 publication; Release saves before relinquishing owner | L1 NFS cannot replace this durability proof. Keep C2/current checkpoint pointer and recovery flows; do not GC checkpoints via cache eviction |
| contracts/src/io.ts + storage/src/{oss.ts,fs.ts,checkpoints.ts,reuse-store.ts} | StorageBackend is object CRUD; oss/fs/mem refs; ReuseObjectStore separately owns reuse/ namespace and bounded eviction only | L2 online remains existing verified StorageBackend; introduce WorkspaceBinding/mount plan **not** generic POSIX-on-OSS; rclone L3 asynchronous, no L2 checkpoint READY from a background copy |
| control-plane/src/reuse-composition.ts + network/src/reuse-policy.ts + relay-npm/src/index.ts + relay-pypi/src/index.ts | v0.5 policy/evidence-bound verified shared reuse + provider-specific npm/PyPI proxy channels | Keep adapters and provenance/cost accounting. OCI registry mirror/BuildKit separate. No second shared blob registry/catalog |
| contracts/src/network.ts + network/src/job-gate.ts + node-agent/src/oci-gated-runtime.ts | egress classes, metadata denies, netns enforcement binding per lease/epoch, holder+workload gated Docker path | Docker gate remains default trusted production policy. New build host, NFS host mount and ingress connector require their **own** separately admitted routes; do not pretend job netns enforces host-side NFS/build traffic |
| contracts/src/runtime-revision.ts + control-plane/src/{runtime-revisions.ts,build-adapter/*} | BuildRequest/source fingerprint, BuildKit→OCI publication verification, immutable manifest digest/media type, READY registry readback | General Dockerfile remains on BuildKit. Cloud-image preparation is bounded qualified path and cannot manufacture OCI digest/READY |
| contracts/src/runtime.ts + cli/src/node-images.ts | NodeImageRevision provider/region image mapping, image bake support; bakeFull waits a **fixed timer** before CreateImage, then can activate globally | Reuse provider image API and registry shape; replace timer with verifiable preparation completion, scrub/quiesce/boot/qualify before publishing; tenant-specific image never activated as generic node default |
| contracts/src/provider.ts + provider-aliyun/src/lifecycle.ts + provider-tencent/src/lifecycle.ts | LaunchSpec image pin, provider TTL, deterministic acquire, createImageFromInstance and imageStatus | Reuse provider creation/health facts. NOTE Tencent lifecycle specifies MIN_SYSTEM_DISK_GIB=50: **no blanket 3–5 GiB worker disk promise**; measure provider-specific minimums |
| node-agent/src/runtime.ts | ProcessRuntime exists for dev/trusted pool; CLI DockerRuntime and ContainerdRuntime(nerdctl) exist | Presence is **not** gated-equivalence proof. Native only exclusive trusted VM until isolated/gated execution is validated. Containerd requires gate/fencing/secret negative suite before opt-in |
| admin/src/pages.ts + admin/src/ui/menu.ts | existing storage/Admin page and UI registration seam | Extend scoped Storage Destinations/Policies/Operations; never expose arbitrary rclone shell command/RC |
| network ingress | no approved Service/Exposure lifecycle implementation was established by this source audit | Small new typed service/ingress record + provider adapter are needed; do not treat cloudflared PID as endpoint evidence |

Referenced upstream reusable architecture: #106 v0.4 L2, #137 and v0.5 frozen L2/Reuse #171–#178, v0.5.1 #258/#247, archived research #13–#24, and #305/#306/#317/#152. **Avoid new architecture Demo unless a high-impact UNKNOWN truly blocks a frozen L2 decision and existing evidence is insufficient (ADS Architecture Research Demo Standard).**

## 3. Single-authority map and dependency direction

~~~text
Authenticated CLI / Admin SSR / HTTP / MCP
                  |
             CommandQueryPort
                  | verified principal + server-derived deployment tenant
  +---------------v----------------------------+
  | Existing Control Plane / SQLite Store       |
  | Job/Environment/Lease epoch/fencing          |
  | RuntimeRevision / Image admission            |
  | Service desire + Exposure identity           |
  | Workspace owner/binding + operation current  |
  | Policy revisions / audit / cost authority    |
  +----+-----------+-------------+--------------+
       |           |             |
  StoragePlan  NetworkPlan  MaterializationPlan / ExposurePlan
       |           |             |
   NFS/OSS/L3    Existing relays       Provider image/BuildKit
   host rclone   gate/proxies          Node Agent Docker/Native
                      |                    |
                 IngressProvider <---- only current admitted Service endpoint
~~~

**Boundary invariants**:
- Control executes CAS/immutable publication decisions; subordinate host adapters return bounded measured facts. Their observations never establish CP authority by themselves.
- Single effective deployment tenant is derived from trusted server configuration/principal; caller tenant fields can be checked against it, never used as selectors. v0.5.1 single-tenant semantics take precedence over pre-existing admin cross-tenant *capabilities* in old contracts.
- Control owns Lease/epoch and current attached Workspace writer. Network and Storage independently enforce their declared plan but may not grant actor identity or create a second lifecycle.
- Trusted Cell location is pinned by provider/region/zone/VPC/subnet and verified before access. Existing placement policy selects capacity. No second Cell scheduler.
- External systems (Cloudflare Access, object store auth, NFS exports, proxy allowlists) are defense-in-depth and cannot substitute runx Authorization.

## 4. Typed seam A — shared HTTP + MCP command/query

The following is **L2 design notation, not current TypeScript/API route code**:

~~~typescript
type EffectiveContext = {
  principalId: string; role: "viewer"|"operator"|"admin";
  effectiveTenant: string; deploymentId: string;
  requestId: string; idempotencyKey?: string;
};
type CommandEnvelope = {
  kind: "build.submit"|"job.submit"|"job.cancel"|"environment.release"|
        "service.setDesired"|"exposure.publish"|"storage.transfer";
  input: unknown; expectedRevision?: string;
};
type CommandOutcome = {
  operationId: string; phase: "ADMITTED"|"RUNNING"|"COMPLETED"|"FAILED"|"AMBIGUOUS";
  resourceRef?: string; error?: TypedFailure; observedAt: string;
};
type QueryEnvelope = {kind: string; resourceRef?: string; cursor?: string; limit?: number};
~~~

MCP and HTTP use exactly the same service method, server-side effective Context, input validation, idempotency key/input fingerprint and operation record; existing Admin and CLI reuse owners where compatible. MCP exposes a bounded allowlist of typed tools mapped to approved commands and reads, never raw host shell/docker.sock/provider keys. Prefer current ApplicationGateway route/admission and transport; add route actions only for **new** capabilities, not duplicate old Job/Environment actions. All mutation endpoints authenticate, authorize at effect boundary, rate-limit and audit; protected operations may need an explicit operator confirmation. GET/logs never expose secrets or foreign lineage. Unsupported Docker engine protocol operations return typed UNSUPPORTED. Do not promise docker CLI wire compatibility, Docker Compose or direct bind mounts.

Transport authenticates principal; CP pins the one effective tenant. Legacy deriveApplicationTenant/admin cross-tenant selection (source-audit finding) must be **wrapped/denied** for v0.6 facades even when older code retains compatibility fields. If deployment security-domain facts are unavailable, fail closed.

## 5. Typed seam B — WorkspaceBinding and durable storage

~~~typescript
type WorkspaceBinding = {
  bindingId: string; workspaceId: string;
  effectiveTenant: string; cellId: string;
  ownerKind: "job"|"environment"; ownerId: string;
  mode: "private_rw"|"approved_shared_ro";
  leaseId: string; epoch: number; policyRevision: string;
  immutableAppRef?: string;
  status: "REQUESTED"|"AUTHORIZED"|"MOUNTING"|"READY"|"STALE"|"UNAVAILABLE";
};
type StorageMountPlan = {
  bindingId: string; nonce: string; target: "/workspace"|"/app"|"/shared";
  serverOwnedExportRef: string; mode: "ro"|"rw";
  allowedCellNetworkRevision: string; ownerEpoch: number;
};
type ArchiveOperation = {
  operationId: string; sourceImmutableRef: string; destinationProfileRevision: string;
  expectedSha256: string; bytes: number;
  state: "QUEUED"|"COPYING"|"VERIFYING"|"PUBLISHED"|"FAILED";
};
~~~

**Workspace identity/rights**: stable Workspace owner is a resource scope, not a login principal. A Job/Environment attachment is authorized by principal/effective tenant, current admitted owner and Lease epoch. CP derives source export/target path from approved Cell configuration; Worker never sends arbitrary mount root. Workspaces separate private RW, immutable RO /app or /shared, ephemeral local scratch; Docker overlay/image graph stays on local filesystem.

**Mount admission sequence**: CP validates authoritative current owner, cell/provider/zone and policy→issues short-lived bounded binding→Cell host verifies NFS server/export and mount identity under private network auth→Node Agent confirms actual mount/readiness and RO/RW without leaking paths→CP performs epoch/currentness recheck→only then mark binding READY and execute. Host-side NFS bypass is not covered by container netns gate; explicit private NFS route+FS permission isolation is mandatory.

**Critical UNKNOWN U-S1: stale NFS writers.** NFSv4.1 AUTH_SYS/root_squash and CP-only epoch checks cannot physically revoke an old writer with a live mount. For v0.6 P0, use a **single active trusted writer per workspace**, no hostile co-location, and withhold new RW attachment until old writer termination or an independently verified per-writer access revocation/fence. If the old host cannot be proven fenced at the export/network/data path, status is BLOCKED_STALE_OWNER rather than READY. A RO shared app bundle may be attached concurrently after immutable hash verification. Any concurrent/multi-tenant RW claim demands additional real isolation evidence and an L2 amendment if this contract cannot be met.

**Durability sequence**: live NFS visibility is NOT Checkpoint persistence. Existing CheckpointSaveTransport + fenced Tx2 remains the durable L2 promotion authority, and verified artifact readback is required. Cache/ReuseObjectStore eviction touches only its own dedicated reuse namespace; never checkpoint or current Workspace by path similarity.

**L3/rclone (optional, noncritical)**: host-controlled typed archive/restore operations with provider-specific Destination Profiles (R2 through rclone S3/Cloudflare, B2 through native b2, SFTP verified SSH host keys, WebDAV strict TLS). Credentials remain server-side secret references; no arbitrary rclone RC, shell, sync-delete, purge or user-supplied remote. Copy to unique immutable prefix, verify manifest/SHA256/readback, commit authoritative location pointer and only then consider retention/GC with fresh reference checks. Archive outage cannot affect L2 Checkpoint validity; restore verifies in staging before fencing/currentness and safe publish. UI in existing Admin Storage section: Overview, Destinations, Policies, Operations, Recovery; L3 management is opt-in and should not block P0 if Product cost/priority does not justify it.

## 6. Typed seam C — Network Policy and protocol adapters

~~~typescript
type NetworkProfileRef = {
  revision: string; effectiveTenant: string; cellId: string;
  egressClass: "none"|"internal"|"registries"|"allowlist"|"internet";
};
type DependencyAdapterBinding = {
  profileRevision: string;
  ecosystem: "npm"|"pypi"|"oci"|"git"|"maven"|"go"|"os"|"http";
  declaredAuthorityId: string; endpointRef: string; credentialRef?: string;
  sourceIntegrityPolicy: string; allowedFallback: "none"|"exact_authority";
};
~~~

Reuse compileEgressPolicy/JobGate and v0.5 evaluateReusePolicy/origin attribution. Each ecosystem remains a separate config+backend module; npm/PyPI already have proven adapter implementation. OCI pulls use native registry mirror and BuildKit's own network config; BuildKit RUN executes in an *independent builder network context*, not the runx job netns. Squid only handles generic controlled HTTP/HTTPS CONNECT and cannot safely act as universal dependency cache or decryption gateway. NFS and authorized OSS private endpoints require dedicated private route policy.

CP signs/pins the effective policy revision; Network Plane provisions, returns installed/readiness evidence for exact lease epoch/context and measured external/internal bytes. No origin swap on authentication failure, digest mismatch or relay outage unless the frozen exact-source policy independently authorizes it; never widen egress on proxy failure. Provider metadata denied. DNS/proxy endpoint drift invalidates readiness until requalification.

**U-N1**: trusted BuildKit builder egress and Cell NFS host route must be separately mapped and verified; existing job netns controls are insufficient proof. P0 production adoption gated on those explicit tests.

## 7. Typed seam D — Image BuildPlan, ApplicationRevision, execution

~~~typescript
type BuildPlan = {
  planId: string; sourceId: string; buildInputFingerprint: string;
  applicationRef?: string; qualifiedNodeImageRevision?: string;
  ociRuntimeRevision?: string;
  desiredBackend: "auto"|"docker"|"native"|"containerd";
  selectedBackend: "docker"|"native"|"containerd";
  selectionReason: string; capabilityProofRef: string;
  networkProfileRevision: string; storageBindingIntent?: string;
  provider?: string; region?: string; arch: "x86_64"|"arm64";
  admission: "ADMITTED"|"UNSUPPORTED"|"BLOCKED";
};
type ImageQualification = {
  nodeImageRevision: string; provider: string; region: string; architecture: string;
  immutableBuildFingerprint: string; preparationCompleteProof: string;
  secretCleanupProof: string; snapshotQuiescenceProof: string;
  freshInstanceBootProof: string; agentHealthProof: string;
  result: "QUALIFIED"|"FAILED"|"UNKNOWN";
};
type ApplicationRevision = {
  immutableArtifactRef: string; digestSha256: string; sourceId: string;
  runtimeCompatibilityRef: string;
};
~~~

**D-07 image-first qualification**: from approved provider bootable system image, prepare OS/agent/tooling/stable deps by bounded script; record deterministic exit/health proof (NOT sleep timeout), sanitize credentials, quiesce, call provider CreateImage, poll provider state then boot a *distinct* instance and verify agent, ABI, network, dependency and cleanup. NodeImageRevision remains host-image authority; a tenant application's revision is an immutable artifact/mapping, never global active NodeImage. Provider/region/arch, disk-minimum, source and environment fingerprints pinned. Reuse current cli/node-images.ts + provider APIs, do not duplicate the cloud service; repair unsafe fixed waiting/global promotion in implementation. Provider-reported AVAILABLE is not QUALIFIED. Tencent CVM currently has 50 GiB minimum system disk code floor; comparative totals cannot assume small image means smaller bill.

**Dockerfile split**: only proven bounded, dependency-stable instructions may be shifted into Cloud Image and safely externalizable application artifact into RO /app; ambiguous multi-stage/RUN/instruction effects remain existing BuildKit→OCI Registry→digest-pinned RuntimeRevision. Docker baseline unchanged. No general Dockerfile parser/transpiler and no mistaken FROM container rootfs→bootable VM claim.

**D-08 execution-first parity**: after image gate, four pinned application/input comparisons: A Docker+Local (baseline), B Docker+NFS (storage delta), C qualified Native+Local (backend delta), D qualified Native+NFS (intersection). Compare exit/status/output checksum and semantic behavior separately from network gate, permission, Lease fencing, NFS failure, latency and total cost. No security PASS inferred from equal outputs. Native P0 only admitted on dedicated trusted/exclusive VM, not mixed untrusted tenants; ProcessRuntime existing code alone does not qualify it. containerd/nerdctl is conditional even if available as CLI, only after holder/network gate, isolation and expiry enforcement parity with Docker; if cost/ops gain absent, leave unsupported.

Backend/image/store selection and fail-closed capability verdict are immutable by operation before side effects. Unsupported explicitly selected Native/containerd produces stable failure. Auto may choose a qualified backend **only before side effects**; never invisibly re-run a mutating job on a different runtime.

## 8. Typed seam E — Service, Exposure, IngressProvider

~~~typescript
type Service = {
  serviceId: string; desiredState: "RUNNING"|"STOPPED";
  environmentId: string; runtimeRevisionRef: string;
  admittedOwnerLeaseId: string|null; admittedOwnerEpoch: number|null;
  observedHealth: "UNKNOWN"|"READY"|"UNHEALTHY";
};
type Exposure = {
  exposureId: string; serviceId: string; endpointIdentity: string;
  visibility: "private"|"authenticated"|"public";
  protocol: "https"|"http"; ingressProviderRef: string;
  policyRevision: string; routeOwnerEpoch: number;
  status: "PENDING"|"HEALTHY"|"UNAVAILABLE"|"STALE";
};
interface IngressProviderPort {
  ensure(plan: unknown): Promise<{receiptRef: string; actualHealth: "healthy"|"unknown"|"failed"}>;
  withdraw(plan: unknown): Promise<{receiptRef: string; effect: "withdrawn"|"unknown"}>;
}
~~~

**D-09**: Service owns stable desire/health/routing, not the execution owner. First implementation should bind its process to an already admitted Environment and existing RuntimeRevision + Lease/epoch; creation/replacement of that Environment goes through existing CP execution services only. Service reconciliation computes desired vs observed, submits bounded CP operations but does not own a new allocator or overwrite epoch. Exposure resolves only the **current admitted owner**, rejects stale endpoints and proves actual policy/route reachability, not simply tunnel-process alive.

Initial HTTP(S) only. Explicit public permission, private/authenticated defaults, identity and DNS ownership approval, Cloudflare Access optional defense-in-depth, credentials isolated from workers and applications. Cloudflare Tunnel is a replaceable network adapter: can run through a durable Cell connector or other bounded deployment only if routing to current private service can be proven; worker replacement preserves stable Exposure ID, not necessarily the physical route. Loss of tunnel, DNS or worker owner causes truthful UNAVAILABLE, never silent public downgrade. Operator reverse proxy/direct ingress remains potential alternate provider behind the same contract, not a required v0.6 implementation.

## 9. Durable state and migrations

Extend existing Control Plane SQLite-backed Store **only for new truly owned v0.6 records**: WorkspaceBinding/OwnerBinding, StorageDestinationProfileRevision and StorageOperation (only if L3 opted in), effective NetworkProfile revision/config status, ImageQualification/BuildPlan reference, immutable ApplicationRevision ref, Service desired/observed and Exposure policy/provider receipts. Existing Job/Environment/Lease/RuntimeRevision/NodeImage, Checkpoint and ReuseCatalog remain original owner tables. No second database or general State Fabric.

Each new mutable record has (effective deployment tenant, stable identity, revision, owner/ref, timestamps, next retry, error status where applicable), unique idempotency constraints, bounded paginated listing and transactional CAS for state transitions. External effects use intent-before-side-effect, deterministic operation key and post-effect observation; UNKNOWN/AMBIGUOUS is not success. Schema upgrades must preserve existing rows and backup/rollback paths and fail closed on unknown revision. Credential values are out-of-band, referenced by opaque secret handle; redacted in console and logs.

Separately configured Cell storage and network host settings may live in existing operator configuration and secrets; no untrusted Git/user/workload input becomes an export path, cloud credential, provider image base, TLS trust anchor or proxy upstream.

## 10. Error, recovery and safety model

| Observed condition | Required typed outcome / non-effect |
|---|---|
| Unsupported Docker wire operation / Native backend / provider feature | UNSUPPORTED; no host/provider effect |
| Caller foreign tenant, stale role, wrong deployment security domain | DENIED or NOT_VISIBLE; zero state change |
| Workspace old Lease/epoch, stale NFS writer not physically fenced | STALE_OWNER / BLOCKED_STALE_OWNER; no second RW READY |
| Cell wrong region/AZ/VPC or NFS unreachable/RO not effective | BINDING_UNAVAILABLE; no Job READY |
| NFS down after run starts | UNAVAILABLE/INTERRUPTED truth; preserve last committed checkpoint; no replay of effects |
| BuildKit push success but digest/publication uncertain | BUILD_AMBIGUOUS; no READY RuntimeRevision |
| Provider image reports AVAILABLE but fresh-instance boot unverified | IMAGE_UNQUALIFIED; no Native promotion |
| Untrusted Dockerfile install or app/ABI split | UNSUPPORTED_NATIVE; stay BuildKit Docker path where user admission permits |
| Squid/npm/PyPI/OCI proxy/registry fallback changes origin/allowlist | POLICY_DENIED; no source/identity drift |
| Existing tenant Worker/Service replaced but endpoint targets prior epoch | EXPOSURE_STALE/UNAVAILABLE; withdraw stale ingress |
| Cloudflare connector running but external route unhealthy | EXPOSURE_UNAVAILABLE; no false HEALTHY |
| rclone remote copy/checksum/credential fails | ARCHIVE_FAILED; unchanged L1/L2 durable source |
| Disk and bandwidth savings on one dimension but end-to-end cost negative | optimization NOT qualified as default |

Transient retries are bounded and idempotent; no automatic execution-side-effect replay across backend. Source/target identities and policy revision pinned at claim; runtime loss may be ambiguous until provider/reaper reconciliation. Admin UI and MCP disclose typed failures and limited evidence reference, not private credential or filesystem paths.

## 11. Falsification, test mapping and required evidence (NOT RUN)

| Test | What must be disproven / oracle | Minimum evidence owner |
|---|---|---|
| L2-01 API parity | MCP and HTTP different tenant, role, ID/key, audit or terminal truth | E2 protocol integration; legacy foreign-tenant negative |
| L2-02 Auth | Admin cross-tenant legacy helper accidentally used to admit second deployment tenant | E1/E2 focused negative and signed boundary |
| L2-03 Workspace identity | Client can request arbitrary NFS export, symlink traversal, cross-owner RW | E2 host mount negative + scoped owner |
| L2-04 NFS stale writer | Old Worker still writes after epoch changes or during replacement | E3 two-real-VM forced kill/fence; no READY if unresolved |
| L2-05 NFS outage | Host mount fails while job falsely READY or durable checkpoint lost | E3 mount/restore/failure test |
| L2-06 L2 checkpoint | NFS file visibility treated as durable C2/Checkpoint publication | E2 existing Save/Release Tx1/Tx2 integration |
| L2-07 Archive optional | B2/R2/SFTP profile can execute arbitrary rclone/delete or publish unchecked copy | E2 typed plan + E3 provider roundtrip when enabled |
| L2-08 Proxy authority | npm/PyPI origin fallback bypasses resolver/source or leaks secret | E2 relay integration, exact-source negative |
| L2-09 BuildKit egress | Job network gate incorrectly assumed to authorize builder context | E3 builder egress/proxy/network assertion |
| L2-10 Cloud image | fixed timer/CreateImage AVAILABLE marks image qualified | E3 real provider prep + fresh boot/health proof |
| L2-11 Provider system disk | advertised small system disk below provider-enforced minimum | E1 provider config + E3 real offer/billing |
| L2-12 Runtime equivalence | Docker/Native outputs match but network/FS/fence differ | E3 four-cell functional and security failure matrix |
| L2-13 containerd | nerdctl availability taken as gated OCI parity | E2/E3 equivalent network gate and recovery |
| L2-14 Service authority | Service directly creates Worker or routes to expired owner epoch | E2 CP CAS/epoch and provider fakes |
| L2-15 Exposure health | cloudflared process alive but endpoint unauthenticated/unreachable | E3 actual private Worker+Tunnel/Access/route outage |
| L2-16 Release integrity | disabled optional provider affects unrelated Jobs; default cost claim is guessed | E3 negative failure and real end-to-end cost receipts |
| L2-17 Version continuity | v0.5.1 single tenant/CI/console behavior regresses | full affected regression + version closeout |

Evidence must identify commit/tree, test artifact, environment/provider, observed negative/positive outcomes and residual unknowns. Real cloud resources and costs require operator-approved limits and cleanup receipts. Never carry mock/E1 success into E3 provider claims or cite another backend's PASS by analogy.

## 12. Known UNKNOWNs, resolution rules, and no-research-bloat posture

- **U-S1 HIGH, conditional implementation gate**: how the selected NFS export/network/host permissions physically reject a zombie writer and hostile path access; P0 must use dedicated trusted one-writer restrictions until real E3 proof. If one-writer cannot be enforced at all, mark shared private RW unsupported and request bounded architecture evidence before enabling it; never release with false isolation.
- **U-N1 MEDIUM, implementation gate**: builder egress and host-side NFS network paths need their own policy enforcement proof.
- **U-I1 MEDIUM, implementation gate**: per-provider image bake success/quiescence/boot and Region/arch/min-root-disk constraints; fall back to existing Docker when not qualified.
- **U-C1 MEDIUM, scope cost gate**: Native/containerd may not reduce full running cost vs Docker (provider root disk minimum, image snapshot, NFS/traffic); keep opt-in/unsupported if evidence cannot qualify.
- **U-E1 MEDIUM, provider gate**: cloudflared and verified authenticated HTTP ingress route, replacement/expiry and DNS policy; use provider-neutral port and truthful unavailable.
- **U-A1 LOW, L2 implementation detail**: exact exposed MCP tool names and REST prefixes may be selected in Task contracts without changing authorization/ownership boundaries.
- **U-L3 LOW, optional lane**: R2/B2/rclone UI automation not required in P0; establish provider/credential and hash semantics only if L3 selected by cost/user priority; do not add release-critical blocker by default.

Architecture Freeze may accept **conditional design** for unqualified mechanisms if ownership, failure and disabled paths are explicit and the required evidence is scheduled at the correct implementation/release gate. A high-impact UNKNOWN affecting even the safe baseline must instead be resolved before Freeze; escalate actual Product contradiction to #318 + explicit amendment. Do not manufacture five new research demos. Reuse files above and real-host tests only where a claim cannot be established without actual OS/cloud behavior.

## 13. Migration/deployment, cost and verification

Deployment starts from existing single-effective-tenant runx and preserves old Job/Environment/Network/Checkpoint semantics with every v0.6 optimization disabled initially. Additive SQLite migrations, version-pinned Operator config, explicit Cell zone binding, secret references, and capability-detected providers. Existing Docker + Local baseline must remain executable when optional Storage/NFS/Ingress/Native/Network profiles are disabled. Install/upgrade must not automatically expose public Service, rewrite NodeImage active pointer or delete existing object data.

Per representative workload compare baseline vs admitted configuration using: minimal provider system disk, snapshots/cloud images, cold/warm launch, immutable app bytes, NFS SSD/cross-AZ traffic/metadata latency, L2 OSS/R2/B2 object ops and restore, relay/origin bytes and correctness, API/ingress overhead, provider failure/operational time. Only aggregate total-cost and resilience evidence can promote an optimization to default. Provider-specific quotas/network billing/locality must be measured rather than assumed.

**Dependency seams for a future post-Freeze Task DAG (NOT tasks yet)**: contract+source audit → Auth/CommandQuery and Workspace/Network policy ownership → independent bounded provider adapters/image qualification/API UI → Image gate, then Runtime+Storage equivalence, then cross-lane Service/Ingress → full regression/security/hidden/provider/cost/packaging closeout. Parallelize only disjoint files and genuine gate independence; no pre-materialized Task Issues or accidental implementation authorization from this L2.

## 14. Review checklist and exact-handoff

Independent reviewer must verify:
1. Frozen PRD and L1 exact blob authority unchanged; five lanes and single effective tenant preserved.
2. No new authority for MCP, Docker API, Service, Storage, Node Image or Network adapters.
3. Untrusted tenant/path/endpoint/credential and stale owner denial occur at actual effect point.
4. Every new record owns only new stable facts; existing Lease/RuntimeRevision/Checkpoint/Reuse stores are reused.
5. Conditional NFS/Squid/Cloudflare/Native/containerd not silently frozen as unconditional defaults.
6. NFS stale-writer U-S1 and BuildKit builder gate U-N1 have real fail-closed restrictions and test oracles.
7. Required E3 qualification and cross-provider cost/ABI limits are explicit, not false PASS.
8. L3/rclone UI stays optional and cannot expand P0 behind the Product Freeze.
9. Implementation can be decomposed with bounded contracts, one concern per PR and no duplicate costly demo stage.
10. Security/failure/rollback/hidden validation and version closure still guard promotion.

**Candidate terminal:** L2_CANDIDATE=READY_FOR_FRESH_REVIEW; L2_FREEZE=NO; TASK_DAG=NOT_AUTHORIZED; IMPLEMENTATION=NOT_AUTHORIZED; RELEASE=NOT_QUALIFIED.
