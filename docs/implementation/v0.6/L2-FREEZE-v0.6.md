# runx v0.6 — L2 Architecture Freeze Record

Status: **FROZEN L2 ARCHITECTURE AUTHORITY**  
Version target: `v0.6.0`  
Date: 2026-10-12  
Program controller: Issue `#318`  
L2 builder: Issue `#328`  
Architecture PR: `#329`  
L2 Freeze gate: Issue `#332`  
Fresh independent review: Issue `#333`  
Pinned standard: `kaicreator-mm/ai-development-standard@b9461d48d902a2c7c00adff6746afc7a02a0ac3e`

## 1. Frozen L2 authority

This record promotes only the exact independently reviewed v0.6 R1 architecture artifact to Frozen L2 Architecture Authority. It does not rewrite the reviewed L2 semantics and does not assert implementation, real-host qualification or release readiness.

```ini
PRODUCT_FREEZE=#327 PASS
PRODUCT_FREEZE_RECORD=docs/implementation/v0.6/PRODUCT-FREEZE-v0.6.md
REVIEWED_L2_HEAD=baf0462e1b5ca9baedc80b110d2cea802cec4887
REVIEWED_L2_TREE=5f79ee8381a37d4afd2f93ce924d32b090e56b0f
REVIEWED_L2_PATH=docs/implementation/v0.6/L2-ARCHITECTURE-EVIDENCE-v0.6.md
REVIEWED_L2_BLOB=b614628c4c2f5bc336fab13283d439fe98bc5fdb
FROZEN_PRD_BLOB=c389060c964b038c63281e7621a1badefbefe9b9
FROZEN_L1_BLOB=c613ac8e03e56b873caeb0a947471b72092b34d8
R0_L2_REVIEW=#330@6112611496 CHANGES_REQUIRED
R1_L2_REVIEW=#333@6112776823 PASS_FOR_L2_FREEZE_DECISION
R1_REVIEW_INDEPENDENCE=PASS
P0=0
P1=0
P2=0
P3=0
```

The reviewed branch name is provenance only. Downstream Task DAG work must resolve architecture authority by the exact reviewed commit/tree/blob above plus this Freeze Record, never by a moving branch tip.

The reviewed L2 file remains byte-for-byte the independently reviewed blob. This Freeze adds only this governance record.

## 2. Review chain and closure

The predecessor fresh review `#330@6112611496` found 2×P1 and 2×P2 architecture defects. The bounded R1 successor on the same PR was then re-reviewed by `#333@6112776823`.

The successor review independently closed:

- `RUNX330-P1-01`: long-running Service STOP/replace over the one active Environment EXECUTE, with fenced control intent, drain/terminal proof before Save/Release, ambiguous-owner fail-closed handling and no second allocator.
- `RUNX330-P1-02`: typed Exposure route identity/currentness plus stable Cell ingress guard, per-request/new-connection current-owner check, stale-route denial on provider withdraw failure and long-lived stream revalidation.
- `RUNX330-P2-01`: immutable Control Plane effective-deployment-tenant pin enforced before effects, including valid signed foreign/admin-selected tenant and direct CP invocation.
- `RUNX330-P2-02`: discriminated backend admission for Docker/containerd OCI vs Native NodeImage/ApplicationRevision/isolation proofs, with P0 Service restricted to Docker gated OCI.

No remaining architecture-stage P0/P1/P2/P3 finding blocks a **conditional** L2 Freeze.

## 3. Frozen authority boundaries

The following architecture boundaries are frozen:

1. **Single Control Plane authority.** Job/Environment, admission, lifecycle, tenant/security-domain authorization, Lease/epoch/currentness, operation state and SQLite transactional decisions remain Control Plane owned. Service, Storage, Network, Ingress and image adapters may not become alternate schedulers or authorization roots.
2. **Single effective deployment tenant.** The immutable Control Plane deployment security-domain configuration is canonical. Signed transport assertions, principal tenant fields, admin selectors or compatibility tenant fields may be verified but may not select another effective deployment domain.
3. **Service over existing execution authority.** P0 long-running Service is Docker gated OCI on the existing Environment EXECUTE lane. Service desired state and Exposure routing do not create a second execution owner.
4. **STOP/replace ordering.** A fenced stop control intent targets the current active execution tuple. Route eligibility is revoked before drain; exact workload/gate teardown and terminal observation precede Save/Release. Ambiguous old-owner termination blocks replacement and side-effect replay.
5. **Ingress currentness enforcement.** Public/authenticated traffic terminates at an approved stable Cell ingress guard, never directly at Worker. Each new request/connection requires current Control Plane owner/policy proof; CP unavailability or unknown currentness fails closed. Old streams are closed/revalidated on epoch/policy rollover.
6. **Workspace writer/currentness separation.** Principal authorization, stable Workspace identity, attachment scope, current writer Lease/epoch and physical mount/fence evidence remain distinct. Storage does not create writer authority.
7. **Execution identity separation.** Docker/containerd use verified OCI RuntimeRevision + digest + gate proof. Native uses qualified NodeImageRevision + immutable ApplicationRevision + exclusive VM/ABI/network/isolation proof and does not require fake OCI identity.
8. **Build/image authority.** BuildKit remains authoritative for arbitrary Dockerfile behavior. Provider image AVAILABLE is not NodeImage qualification; fresh-instance boot and capability evidence remain required.
9. **Durability hierarchy.** NFS/shared Workspace does not replace immutable Checkpoint Save Tx2 or durable object-backed checkpoint authority. Optional archive/rclone remains noncritical and cannot displace canonical durability.
10. **No hidden authority expansion.** Network proxies, Cloudflare Tunnel, rclone, NFS, BuildKit and provider image APIs remain bounded adapters/mechanisms, not lifecycle or identity authorities.

## 4. Conditional mechanisms and unresolved real-host evidence

L2 Freeze adopts the design and fail-closed disposition; it does **not** convert implementation/real-host UNKNOWN into PASS.

```ini
U_S1_DISPOSITION=CONDITIONAL_FAIL_CLOSED_E3_GATE_NOT_RUN
U_N1_DISPOSITION=CONDITIONAL_BUILD_HOST_E3_GATE_NOT_RUN
REAL_CLOUD_IMAGE_FRESH_BOOT=NOT_RUN
REAL_TOTAL_COST_QUALIFICATION=NOT_RUN
REAL_NFS_ZOMBIE_WRITER_FENCE=NOT_RUN
REAL_BUILDKIT_HOST_EGRESS_GATE=NOT_RUN
REAL_INGRESS_FAILED_WITHDRAW_EXTERNAL_REQUEST=NOT_RUN
REAL_LONG_LIVED_STREAM_REVOCATION=NOT_RUN
RCLONE_OPTIONAL_PROVIDER_ROUNDTRIP=NOT_RUN
NATIVE_RUNTIME_EQUIVALENCE=NOT_RUN
CONTAINERD_GATE_PARITY=NOT_RUN
```

Until corresponding evidence owners pass:

- shared private RW Workspace must remain single trusted writer and withhold a successor writer when stale-owner physical fencing is unproved;
- BuildKit builder egress and host-side NFS path must not inherit ordinary job-netns proof;
- old-route/CP-outage ingress must remain fail-closed;
- Native/containerd and provider-specific image defaults remain conditional/unsupported where qualification is absent;
- cost claims remain hypotheses, not release defaults.

## 5. Required downstream Task DAG mapping

Task DAG creation is now authorized to **start**, but each executable Task Pack must map to the frozen L2 and follow Tests → Contract → Implementation → Failure Handling → Reference.

The DAG must preserve at least these dependency groups:

- shared Control Plane effective-tenant/effect-ingress contract before new API/MCP/Storage/Service effects;
- backend `AdmittedExecutionPlan` contract before Docker/containerd/Native materialization changes;
- Service execution-control contract before Service/Exposure implementation;
- Cell ingress currentness guard before public Exposure can qualify;
- Workspace binding/current-writer contract before shared RW enablement;
- Network/BuildKit host-path enforcement before network optimization can qualify;
- image qualification/fresh-boot evidence before Native promotion;
- cross-lane integration only after each lane contract is independently validated.

Independent lanes may run in parallel when write-sets and frozen contracts permit; no artificial serialization is required.

## 6. Gate transition

A successful L2 Freeze establishes only:

```ini
PRODUCT_STAGE=FROZEN
L2_STAGE=FROZEN
L2_AUTHORITY_HEAD=baf0462e1b5ca9baedc80b110d2cea802cec4887
L2_AUTHORITY_TREE=5f79ee8381a37d4afd2f93ce924d32b090e56b0f
L2_AUTHORITY_BLOB=b614628c4c2f5bc336fab13283d439fe98bc5fdb
TASK_DAG_STATE=AUTHORIZED_TO_START
IMPLEMENTATION_AUTHORIZATION=NO
PR_MERGE_AUTHORIZATION=NO
RELEASE_QUALIFIED=NO
TAG_AUTHORIZED=NO
```

This Freeze does not merge PR `#329`, does not authorize implementation, does not qualify any real-host mechanism, and does not authorize release/tagging.

## 7. Amendment and currentness rule

Any semantic architecture change to the frozen L2 artifact requires a successor exact-subject review and a new Freeze adoption. Downstream tasks may not silently reinterpret or weaken the fail-closed boundaries above.

If the reviewed L2 file, frozen Product blobs or review provenance no longer match these exact identities, Task DAG work must stop and rebind to a valid successor authority before continuing.
