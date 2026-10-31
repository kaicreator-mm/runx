# runx v0.6.3 — L2 Architecture Candidate R0

Baseline: `main@b9e0c953d9bfd5834315012426fd8e10c21bdd7c` | target: `version/v0.6.3` | tracker: [#631](https://github.com/kaicreator-mm/runx/issues/631).
**DRAFT / NOT FROZEN.** No Product, L2, DAG, Review, Validation, Release, native Task Claim or cloud-effect PASS is implied.

## Immutable project boundaries

Monorepo with `packages/cli` composition root; CP owns durable operations/lease/admission; existing Provider adapters execute real cloud effects; Woodpecker is a consumer, not a global scheduler authority; external Agent owns SSH private key and terminal. No second resource/lease/operation/sweeper authority. Production side effects are deferred to expressly authorized E3.

### AD-1 — Unified effective configuration

New strict `CellProfile / WorkerProfile / RuntimeProfile / ScalingPolicy / SecretRef` contracts live in `packages/contracts`; CLI parses once, explicitly migrates supported legacy fields and rejects unknown/misaligned fields rather than silently stripping them. Effective Cell revision is immutable per acquire and redacted in evidence. `WorkerLaunchPlan` binds configuration revision, backend, Cell topology, selected image, agent labels, env/proxy, route+SG plans, required capabilities and lease TTL. Running leases retain release-required snapshots even after config update.

### AD-2 — Cell networking is one composition with separate lifetimes

Cell-scoped proxy listener/routing and shared Cell security-group rules are **Cell-managed**, not deleted when one worker lease ends. Worker-specific SG/SSH grants are **Lease-managed**. Provider network selection consumes Cell VPC/vSwitch/zone/routing constraints, never silently selects a different default VPC. Proxy, bootstrap, readiness, SG ingress/egress use the same Cell-derived endpoint plan. Egress none/internal cannot be widened; no public proxy/SSH/NFS exposure.

### AD-3 — Ready is capability projection, not an alternative state machine

Project `compute_ready`, `network_ready`, `ssh_ready`, `agent_ready` onto existing operation/lease identity and existing state. Workload declares needed capabilities: Woodpecker cannot register to claim jobs before network+runtime probes pass; normal compute does not require ZCode; AgentTask needs local SQLite snapshot restore and private NFS RW. Failures have bounded stage/endpoint evidence and backoff, never a fake green agent heartbeat.

### AD-4 — Label-aware autoscaling uses task identity

`/api/queue/info` global totals alone do not prove a Cell's demand. Woodpecker adapter must preserve enough label/backend/cell facts to match queued and running workflow to candidate agent labels, including server-side filter semantics where available. Desired, current and idle-release logic are scoped to the same selector; foreign/local tasks neither buy VMs nor block release. Avoid global running count as busy evidence for another Cell.

### AD-5 — MCP is transport and bounded tool interface

Pin official `@modelcontextprotocol/sdk` and supported Zod version; separate `packages/mcp` owns HTTP protocol, auth and tools, not Provider AK. One owner-scoped bearer credential, loopback listener, Caddy TLS entrypoint, bounded inputs/outputs and secret redaction. M02 must declare `@ecf/mcp` in `packages/cli/package.json` plus pnpm workspace lock (M01 has already added the MCP package), and install a typed optional tool-port composition registry. Later M03/M04 implement separate tool-port providers without concurrent edits to central `cli/src/mcp-composition.ts`, preserving independent image and Worker implementation lanes. `initialize/tools/list/tools/call` through a real SDK Client is mandatory. CP command/query and trusted service composition determine effects. Existing `/v1/v06/mcp/*` HMAC HTTP facade remains an internal compatibility surface, never misrepresented as a standard MCP endpoint.

### AD-6 — Single durable operation and image identity

`NodeImageRevision` (existing CP registry) remains the identity of VM image with compatible Agent capabilities. Do **not** create a third durable `AgentImageRevision` registry separate from `NodeImageRevision`, nor confuse OCI `RuntimeRevision` with a bootable VM image. `runx_image_create/status/list` use a **single new additive CP Store-owned resource operation journal**, not `packages/cli/src/node-images.ts` process-local `builds: Map` as replay authority. This journal contains the `image_build` and `agent_task` operation kinds with typed durable status, request fingerprint/idempotency, pinned tenant, linked image/lease IDs and redacted result/error references. It is **not** a second resource or scheduling authority: `NodeImageRevision` is still the sole image publication registry; existing CP Lease/Allocation remains the sole VM/Worker acquisition and release authority; OCI RuntimeBuild operations remain RT003-owned and never get reinterpreted as VM image builds. The CP Store `store-contract.ts` port, `SqliteStore` compatibility facade, one Unit of Work, repository module and additive migration are the sole persistence path. M03 implements the journal and first `image_build` kind; A03 reuses that exact journal for `agent_task`, **without** another AgentTask table or registry. Worker create/status/release (M04) uses the existing durable Lease id + idempotency key rather than creating a new durable Worker state machine. Image build may take time but MCP submit returns an ID promptly. Only verified, immutable registered image can create Worker. M03 may add backward-compatible optional Agent-capability metadata to existing `packages/contracts/src/runtime.ts` NodeImageRevision; it must preserve old serialized registry revisions and launch compatibility, and must not create a separate AgentImage registry. Provider size is measured, not inferred from tar size.

### AD-7 — CP-owned Worker Lease, SSH, orphan cleanup

`runx_worker_create/status/list/release` map to existing CP lease/acquire/Provider lifecycle. Dedup request ID against persisted operation identity; timeouts can be OUTCOME_UNKNOWN, not automatically unperformed. Runx only receives SSH **user public key**, worker reports unique **host public key** through trusted control channel; external agent uses its private key and SSH terminal. Gateway is constrained to target worker, without public SSH or agent-forwarding. Extend existing Sweeper for TTL/deadman + builder/SSH/temporary resource cleanup, preserving registered images and NFS state.

### AD-8 — Durable Tally task state is not ZCode's SQLite DB

Keep live ZCode WAL DB on ephemeral local filesystem; use consistent online backup/checkpoint into private NFS, then restore locally on next worker before actual `--resume`. NFS owns Tally workspace, separate task/result/audit manifest, artifacts and consistent snapshots; no long-lived secrets. Single active writer per project/session in first release. An incomplete task is reported INCOMPLETE rather than fabricated success after Spot termination. A real crash-resume test is mandatory, not inferred from normal A→B shutdown.

### AD-9 — Authoritative deployment and validation

`ecf-serve` and standalone `ecf-admin` read one config but Admin composes provider capabilities without second active CP/SQLite. CP lease hot query is server-side bounded and **pageable by stable created_at+lease_id cursor**; live views filter `purpose=woodpecker` and recoverable lease states in SQL, not by loading all terminal rows and filtering in JS. Pagination must not silently truncate the countable active set; the scaler consumes all bounded pages or reports INCOMPLETE/BLOCKED and performs no purchase/release decision on a partial set. Audit uses independent bounded history pages. B02 owns Store interface + SqliteStore facade, lease/woodpecker repositories and the **first additive archive/GC migration**, preserving agent mapping, current idempotency and tenant. Terminal record retention or archival requires safe order and no active child references removed. M03 waits for B02 to land and alone owns the **next additive operation-journal migration** and associated Store edits. A03 consumes M03's port without its own Store schema change. Four qualification stages: independent Woodpecker V01, independent MCP V02, independent Agent/Tally V03/#637, integrated exact-SHA CI + release authority. No implicit production scale enable or budget authorization.

## L2 open judgments (review owners)

1. **Decision taken for R2:** B02 first exposes live + paged audit + retention through existing Store facade/port and additive archive migration; M03 builds an additive CP Store resource-operation journal (image_build, agent_task) with one UoW and no provider authority; M04 binds Worker to canonical Lease; A03 consumes M03 journal. Independent R2 must verify this remains minimal and doesn't compete with RT003's OCI build operations.
2. Exact schema/version strategy for adding Agent-capability metadata to frozen `NodeImageRevision`; legacy revisions must remain readable; unknown fields may not be silently allowed in new config.
3. SSH host-key proof channel and authority for private gateway readiness; no untrusted keyscan assumption.
4. NFS consistency point and crash recovery guarantee: last complete checkpoint is recoverable, potentially losing in-flight work, not arbitrary zero-data-loss.
5. Confirm Woodpecker source queue label matching capabilities with the deployed server's actual API version and filter behavior, else fail closed for unsupported selectors.

Prior independent R1 #640 was BLOCK (P1=2); changes proposed for R2. L2_REVIEW_R2=NOT_RUN; L2_FREEZE=NO. No source implementation or new Task claim authorized by this candidate alone.
