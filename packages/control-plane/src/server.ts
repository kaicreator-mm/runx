/**
 * createControlPlane — composition root for the ECF control plane (§6, §21 M2).
 * Wires store + services + HTTP API and owns the background loops (scheduler
 * tick, lease renew/observe, sweeper, pool staleness, catalog refresh).
 *
 * Tests drive the exposed tick methods directly for determinism; start() is
 * for production/CLI use.
 */
import type { FastifyInstance } from "fastify";
import { BuildRequestSchema, EcfError, JobSpecSchema, signAgentToken } from "@ecf/contracts";
import { createV06CellIngressGuard } from "@ecf/network";
import { z } from "zod";
import type {
  LeaseEngine,
  OfferEngine,
  Provider,
  RuntimeRef,
  RuntimeRevision,
  RuntimeRevisionExecutionIdentity,
  ExecutionSpec,
  StorageBackend,
  StorageCredentials,
  WorkerLaunchPlan,
} from "@ecf/contracts";
import { createApi, registerV06CommandRoutes } from "./api.ts";
import { AgentGateway } from "./agent-gateway.ts";
import { EnvironmentAgentRegistry, allocationRefFromRecord } from "./environment-agent-registry.ts";
import type { EnvironmentService } from "./environments.ts";
import { composeEnvironmentDomainBase, composeEnvironmentDomainServices } from "./composition.ts";
import type { ComposedEnvironmentDomain } from "./composition.ts";
import { registerApplicationRoutes, createHmacApplicationAssertionVerifier } from "./application-gateway.ts";
import { createJobFromRevisionEndpoint, JOB_FROM_REVISION_INVOKE_PATH } from "./job-from-revision-endpoint.ts";
import type { V06TrustedBuildHostBinding } from "./v06-qualified-build-owner.ts";
import { resolveV06OciAssignment } from "./v06-oci-assignment-owner.ts";
import type { StorageCredentialsFactory } from "./agent-gateway.ts";
import { CatalogService } from "./catalog.ts";
import type { CatalogRefresher } from "./catalog.ts";
import { ControlPlaneConfigSchema, NodeImageRegistry, addSeconds, defaultClock } from "./config.ts";
import type { Clock, ControlPlaneConfig } from "./config.ts";
import { AgentBootPublisher } from "./agent-boot.ts";
import { AgentIdentityService } from "./agent-identity.ts";
import { AgentTaskDispatchBoard } from "./agent-task-dispatch.ts";
import { EvidenceService } from "./evidence.ts";
import { JobService } from "./jobs.ts";
import { LeaseManager } from "./leases.ts";
import { PoolManager } from "./pool.ts";
import { Scheduler } from "./scheduler.ts";
import { SqliteStore } from "./store/sqlite.ts";
import type { Store } from "./store/sqlite.ts";
import type { V06DeploymentDomain } from "./v06-tenant-guard.ts";
import { createV06CommandService } from "./v06-command-service.ts";
import type { V06CommandServicePorts } from "./v06-command-service.ts";
import { createV06IngressCurrentnessReader } from "./v06-ingress-currentness.ts";
import { createV06ServiceStartCommand } from "./v06-service-command-owner.ts";
import { createV06OperatorExposurePublisher } from "./v06-exposure-operator-publisher.ts";
import { createV06OperatorIngressRuntime } from "./v06-operator-ingress-runtime.ts";
import { createV06SshCurrentnessReader } from "./v06-ssh-currentness.ts";
import type { V06TrustedSshTargetResolver } from "./v06-ssh-currentness.ts";
import { createV06SshGrantService } from "./v06-ssh-grant-service.ts";
import type { V06SshGrantServicePorts } from "./v06-ssh-grant-service.ts";
import {
  acceptV06AuthenticatedServiceRunning,
  V06RunningEvidenceSchema,
} from "./v06-service-lifecycle.ts";
import { Sweeper } from "./sweeper.ts";
import { WoodpeckerService } from "./woodpecker.ts";
import { NodeImageOperations } from "./node-image-operations.ts";
import { createWorkerSshBridge } from "./worker-ssh-bridge.ts";
import type { WorkerSshBridge, WorkerSshBridgeConfig } from "./worker-ssh-bridge.ts";

export interface ControlPlaneDeps {
  /** Offer collection/ranking/stock (implemented by @ecf/spotpick). */
  offerEngine: OfferEngine;
  /** Lease lifecycle against real providers. */
  leaseEngine: LeaseEngine;
  /** Registered providers; GC-capable ones feed the sweeper (§17.5). */
  providers?: Provider[];
  /** One trusted CLI-composed factory; never supplied by an HTTP/job caller. */
  workerLaunchPlanFactory?: (leaseId: string) => WorkerLaunchPlan;
  /** Persistent layer for artifacts/inputs (§9); optional in dev. */
  storage?: StorageBackend;
  clock?: Clock;
  /** Overrides the default task-scoped credential minting (§16.3). */
  storageCredentialsFactory?: StorageCredentialsFactory;
  /** Resolves runtime refs to full revisions for assignments (§7.4). */
  runtimeRegistry?: (ref: RuntimeRef, tenant: string) => RuntimeRevision | undefined;
  /** Narrow READY execution identity for the gated OCI lane. */
  runtimeIdentityRegistry?: (ref: RuntimeRef, tenant: string, jobId: string) => RuntimeRevisionExecutionIdentity | undefined;
  /** ENV003 internal lifecycle authority; API002/WIR001 may supply it later. */
  environmentService?: EnvironmentService;
  /** Market-data snapshot source for the catalog loop (§18). */
  catalogRefresher?: CatalogRefresher;
  /**
   * WIR001: pre-composed environment domain (composition override). When
   * neither this nor `environmentService` is supplied and the config does not
   * disable environments, the domain is composed internally from the same
   * inputs (store/leases/pool/offerEngine/storage/clock).
   */
  environmentDomain?: ComposedEnvironmentDomain;
  /** X01: opt-in immutable deployment security domain for v0.6 only. */
  v06DeploymentDomain?: V06DeploymentDomain;
  /** X01: reviewed command/query owner ports. Missing handlers stay UNSUPPORTED. */
  v06CommandPorts?: V06CommandServicePorts;
  /**
   * CJ6 B1d: trusted OPERATOR-owned immutable profile registry. Absent
   * means service.setDesired remains UNSUPPORTED, never a caller JSON command.
   * The resolved spec must be bound to the exact READY OCI revision.
   */
  v06ApprovedServiceProfile?: (profileRef: string, revisionId: string) =>
    Promise<ExecutionSpec | null>;
  /** X01/G01: operator-owned stable Cell guard identity; never a Worker target. */
  v06CellIngressIdentity?: string;
  /** Trusted operator-only capability; NEVER decoded from HTTP/MCP, persisted
   * user config or caller-supplied Service arguments. The callback must inspect
   * the REAL external ingress and return a verified receipt. */
  v06OperatorExposure?: Pick<
    Parameters<typeof createV06OperatorExposurePublisher>[0],
    "approval" | "ensureVerifiedOperatorIngress"
  >;
  /** Explicit trusted operator startup; bearer/target map never come from a
   * command or Service K01 payload. The bridge is loopback-only. */
  v06OperatorLoopback?: {
    operator_bearer_secret: string;
    resolveApprovedPrivateTarget: (ref: string) =>
      Promise<{ address: string; port: number } | null>;
    streamRecheckMs?: number;
    /** Trusted end-user/private Cell authentication, never the operator bearer. */
    verifiedCaller?: NonNullable<Parameters<typeof createV06OperatorIngressRuntime>[0]["verifiedCaller"]>;
  };
  /** Operator-only SSH Gateway CP capability. All callbacks must be bound by
   * verified operator composition, NEVER ecf.config.json or caller HTTP/MCP.
   * Absent => SSH access stays disabled, with no EIP fallback. */
  v06SshGateway?: Pick<V06SshGrantServicePorts,
    "gateway" | "canAccessInstance" | "isClientGatewayKeyApproved" | "isPrincipalCurrent" | "newGrantId"> & {
    resolver: V06TrustedSshTargetResolver;
  };
  /** T07 fence-callback surface: the trusted Gateway-side physical session
   * fencer, invoked by the grant service AFTER a durable CAS revoke. Same
   * composition rules as v06SshGateway; absent => revocation reports the
   * truthful NOT_COMPOSED fence verdict. */
  v06SshGrantFence?: NonNullable<
    Parameters<typeof createV06SshGrantService>[0]["fenceRevokedGrant"]
  >;
  /** Privileged in-process Build Host binding, never HTTP/MCP/tenant config. */
  v06QualifiedBuildHost?: V06TrustedBuildHostBinding;
  /** Heartbeat-process-owned Worker SSH authority and private MCP bridge. */
  workerSshGateway?: WorkerSshBridgeConfig;
}

export interface ControlPlane {
  api: FastifyInstance;
  store: Store;
  jobs: JobService;
  leases: LeaseManager;
  pool: PoolManager;
  scheduler: Scheduler;
  gateway: AgentGateway;
  environmentAgents: EnvironmentAgentRegistry | null;
  /** WIR001: composed environment domain (null when disabled/uncomposed). */
  environmentDomain: ComposedEnvironmentDomain | null;
  /** X01 v0.6 convergence surfaces; null preserves legacy-only deployments. */
  v06CommandService: ReturnType<typeof createV06CommandService> | null;
  v06IngressCurrentness: ReturnType<typeof createV06IngressCurrentnessReader> | null;
  /** Trusted in-process CP grant API; not auto-exposed via HTTP or MCP. */
  v06SshGrantService: ReturnType<typeof createV06SshGrantService> | null;
  /** Worker grant authority shared by the private MCP bridge and Gateway UDS. */
  workerSsh: WorkerSshBridge | null;
  /** #830 CP Cell boot-manifest publisher + pinned handler staging (null = disabled). */
  agentBoot: AgentBootPublisher | null;
  /** #847 P1-B/P1-C: guest identity service (null = routes disabled). */
  agentIdentity: AgentIdentityService | null;
  /** #847 P1-C: in-process agent-task dispatch board (null = channel off). */
  agentTaskDispatch: AgentTaskDispatchBoard | null;
  /** In-process operator-only explicit publish(), never an HTTP/MCP route.
   * Null unless a trusted exact-domain approval and callback are supplied. */
  v06OperatorExposure: ReturnType<typeof createV06OperatorExposurePublisher> | null;
  /** NULL unless trusted v0.6 domain + live ENV003 + approved ingress exist.
   * A caller must explicitly start the loopback listener. */
  v06OperatorIngress: {
    listenLoopback(port: number): Promise<number>;
    address(): ReturnType<ReturnType<typeof createV06OperatorIngressRuntime>["address"]>;
  } | null;
  /**
   * X01/G01 trusted wrappers. Security context is fixed by the selected
   * method; callers cannot supply authenticated/private booleans.
   */
  v06IngressGuard: {
    admitAuthenticated(route: unknown): ReturnType<ReturnType<typeof createV06CellIngressGuard>["admit"]>;
    admitPrivate(route: unknown): ReturnType<ReturnType<typeof createV06CellIngressGuard>["admit"]>;
    admitPublic(route: unknown): ReturnType<ReturnType<typeof createV06CellIngressGuard>["admit"]>;
    revalidateAuthenticated(route: unknown): ReturnType<ReturnType<typeof createV06CellIngressGuard>["revalidateStream"]>;
    revalidatePrivate(route: unknown): ReturnType<ReturnType<typeof createV06CellIngressGuard>["revalidateStream"]>;
    revalidatePublic(route: unknown): ReturnType<ReturnType<typeof createV06CellIngressGuard>["revalidateStream"]>;
  } | null;
  sweeper: Sweeper;
  evidence: EvidenceService;
  woodpecker: WoodpeckerService;
  catalog: CatalogService | undefined;
  nodeImages: NodeImageRegistry;
  /** M03: durable image build operation journal over the same CP Store/UoW. */
  nodeImageOperations: NodeImageOperations;
  config: ControlPlaneConfig;
  /** Ring buffer of recent background-loop failures (supervisor observability). */
  loopErrors: { loop: string; error: unknown; at: string }[];
  start(): void;
  stop(): void;
  close(): Promise<void>;
}

/** Default §16.3 factory: task-scoped prefix + short expiry, no long-lived keys. */
function defaultStorageCredentialsFactory(
  config: ControlPlaneConfig,
  clock: Clock,
): StorageCredentialsFactory {
  return (job, artifactPrefix) => {
    const creds: StorageCredentials = {
      backend: config.storage.scheme,
      access_key_id: null,
      access_key_secret: null,
      security_token: null,
      bucket: config.storage.bucket ?? null,
      region: config.storage.region ?? config.homeRegion,
      endpoint: config.storage.endpoint ?? null,
      // Worker may only touch its own job prefix (§16.3 least privilege).
      key_prefix: `tenants/${job.spec.job.tenant}/${artifactPrefix}`,
      expires_at: addSeconds(clock(), config.storage.credentialTtlSeconds),
    };
    return creds;
  };
}

export function createControlPlane(rawConfig: unknown, deps: ControlPlaneDeps): ControlPlane {
  const config = ControlPlaneConfigSchema.parse(rawConfig);
  if (deps.v06DeploymentDomain != null) {
    if (config.effectiveTenant == null ||
        config.effectiveTenant !== deps.v06DeploymentDomain.tenant ||
        config.deployment !== deps.v06DeploymentDomain.deployment_id) {
      throw new EcfError(
        "validation",
        "v0.6 deployment domain must exactly match configured effective tenant and deployment identity",
      );
    }
  }
  if (deps.workerSshGateway != null && deps.v06DeploymentDomain == null) {
    throw new EcfError("validation", "Worker SSH bridge requires a trusted v0.6 deployment domain");
  }
  if (deps.workerSshGateway != null && deps.v06SshGateway != null && (
      deps.workerSshGateway.gateway.id !== deps.v06SshGateway.gateway.id ||
      deps.workerSshGateway.gateway.host_key_fingerprint !== deps.v06SshGateway.gateway.host_key_fingerprint)) {
    throw new EcfError(
      "validation",
      "Worker and Environment SSH lanes must pin the same Gateway identity at the shared UDS",
    );
  }
  const clock = deps.clock ?? defaultClock;
  const assertionVerifier =
    config.principalChannel != null && config.principalChannel.secret.length >= 16
      ? createHmacApplicationAssertionVerifier({
          secret: config.principalChannel.secret,
          ...(config.principalChannel.keyId != null ? { keyId: config.principalChannel.keyId } : {}),
        })
      : undefined;

  const store = new SqliteStore(config.dbPath);
  let nodeImages: NodeImageRegistry;
  try {
    // D002 (#35): SQLite is the mutable NodeImage authority. Config seeds an
    // uninitialized durable registry exactly once; every later start reconstructs
    // from durable state, so stale config can never roll back runtime activation.
    // The snapshot (and its corruption guards) is resolved before the registry is
    // exposed to the scheduler/Admin/API.
    let nodeImageSnapshot = store.getNodeImageRegistrySnapshot();
    if (!nodeImageSnapshot.initialized) {
      nodeImageSnapshot = store.seedNodeImageRegistry(
        config.nodeImages,
        config.activeNodeImageRevision ?? null,
        clock(),
      );
    }
    nodeImages = new NodeImageRegistry(nodeImageSnapshot.revisions, nodeImageSnapshot.activeRevisionId, {
      register: (revision, activate) => {
        store.registerNodeImageRevision(revision, activate, clock());
      },
    });
  } catch (err) {
    // Fail closed without leaking the store handle (Windows keeps the file
    // locked otherwise).
    store.close();
    throw err;
  }

  // M03: one journal service bound to the exact Store owned by this CP.
  const nodeImageOperations = new NodeImageOperations({ store, clock, registry: nodeImages });
  const jobs = new JobService({ store, clock, requeueBackoffSeconds: config.requeueBackoffSeconds });
  const pool = new PoolManager({
    store,
    clock,
    homeRegion: config.homeRegion,
    fixedPoolCostPolicy: config.fixedPoolCostPolicy,
    heartbeatIntervalSeconds: config.heartbeatIntervalSeconds,
    stalenessMultiplier: config.poolStalenessMultiplier,
  });
  const evidence = new EvidenceService({ store });
  // #830: the CP-owned Cell boot-manifest producer. Config-gated (absent =
  // disabled); the legacy user-data bootstrap path stays fully functional.
  const agentBoot = config.agentBoot != null
    ? new AgentBootPublisher({
        root: config.agentBoot.root,
        defaultKind: config.agentBoot.defaultKind,
        clock,
        ...(config.agentBoot.cellProxyEndpoint != null ? { cellProxyEndpoint: config.agentBoot.cellProxyEndpoint } : {}),
        ...(config.agentBoot.cellSshEndpoint != null ? { cellSshEndpoint: config.agentBoot.cellSshEndpoint } : {}),
        ...(config.agentBoot.cpEndpoint != null ? { cpEndpoint: config.agentBoot.cpEndpoint } : {}),
      })
    : null;
  const leases = new LeaseManager({
    store,
    engine: deps.leaseEngine,
    ...(agentBoot != null ? { agentBoot } : {}),
    jobs,
    providers: deps.providers ?? [],
    workerLaunchPlanFactory: deps.workerLaunchPlanFactory,
    clock,
    config: {
      deployment: config.deployment,
      leaseTtlSeconds: config.leaseTtlSeconds,
      renewLeadSeconds: config.renewLeadSeconds,
      retryOnInterrupt: config.retryOnInterrupt,
    },
  });

  // WIR001 (S5 composition): unless the legacy `environmentService` injection
  // seam is used or the config disables the environment feature, compose the
  // environment domain (RT003 → ALLOC001 → ENV002) here — before the gateway,
  // so the composed RT003 lookup feeds the gateway's `runtimeRegistry` (legacy
  // RuntimeRef→RuntimeRevision projection semantics, agent-gateway.ts:490).
  const domainBase = deps.environmentService == null && deps.environmentDomain == null && config.environments?.enabled !== false
    ? composeEnvironmentDomainBase({
        store,
        config,
        leases,
        pool,
        offerEngine: deps.offerEngine,
        ...(deps.storage != null ? { storage: deps.storage } : {}),
        ...(deps.v06DeploymentDomain != null ? { v06DeploymentDomain: deps.v06DeploymentDomain } : {}),
        ...(deps.v06QualifiedBuildHost != null ? { v06QualifiedBuildHost: deps.v06QualifiedBuildHost } : {}),
        clock,
      })
    : null;
  const gateway = new AgentGateway({
    store,
    jobs,
    leases,
    pool,
    evidence,
    clock,
    config: {
      agentSecret: config.agentSecret,
      retryOnInterrupt: config.retryOnInterrupt,
      requeueBackoffSeconds: config.requeueBackoffSeconds,
      networkCostModel: config.networkCostModel,
      gate: config.gate ?? null,
      v06OciPendingMaxSeconds: config.v06OciPendingMaxSeconds,
    },
    storageCredentialsFactory: deps.storageCredentialsFactory ?? defaultStorageCredentialsFactory(config, clock),
    runtimeRegistry: deps.runtimeRegistry ?? domainBase?.runtimeRegistry,
    runtimeIdentityRegistry: deps.runtimeIdentityRegistry ?? domainBase?.runtimeIdentityRegistry,
    // V0.6 admission always reads this exact durable CP Store, even when a
    // custom EnvironmentDomain is injected. No missing-port/process fallback
    // and no authority from caller DTO or legacy runtimeRegistry override.
    ...(deps.v06DeploymentDomain != null ? {
      ociRuntimeRegistry: (ref: RuntimeRef, jobTenant: string) => resolveV06OciAssignment({
        store, ref, jobTenant, deploymentTenant: deps.v06DeploymentDomain!.tenant,
      }),
    } : {}),
  });
  // Elastic workers bootstrap with a lease-bound agent token (§16); the
  // agent_id slot carries the lease id — real agent ids appear at heartbeat.
  const agentTokenSigner = (leaseId: string, epoch: number): string =>
    signAgentToken({ agent_id: leaseId, lease_id: leaseId, epoch }, config.agentSecret);

  const scheduler = new Scheduler({
    store,
    jobs,
    leases,
    pool,
    evidence,
    offerEngine: deps.offerEngine,
    config,
    nodeImages,
    clock,
    agentTokenSigner,
  });
  const woodpecker = new WoodpeckerService({
    store,
    jobs,
    leases,
    pool,
    offerEngine: deps.offerEngine,
    config,
    nodeImages,
    clock,
    agentTokenSigner,
  });
  const sweeper = new Sweeper({
    store,
    leases,
    providers: deps.providers ?? [],
    config: { deployment: config.deployment, graceSeconds: config.graceSeconds },
    clock,
  });
  const catalog = deps.catalogRefresher
    ? new CatalogService({ store, refresher: deps.catalogRefresher, deployment: config.deployment, clock })
    : undefined;

  // #847 P1-B: guest identity attestation. Config-gated (absent = routes
  // absent); tokens are minted with the SAME HMAC + epoch fence the gateway
  // authenticates, so release/sweeper epoch rolls revoke them implicitly.
  const agentIdentity = config.agentIdentity != null
    ? new AgentIdentityService({
        leases: store,
        clock,
        config: config.agentIdentity,
        issueToken: (agentId, leaseId, epoch) => signAgentToken({ agent_id: agentId, lease_id: leaseId, epoch }, config.agentSecret),
      })
    : undefined;

  // #847 P1-C: the in-process agent-task dispatch board. Always composed with
  // the serving API when identity is configured — the runner side (CLI serve
  // composition) and the guest channel share this exact instance.
  const agentTaskDispatch = agentIdentity != null ? new AgentTaskDispatchBoard() : undefined;

  const api = createApi({
    store,
    jobs,
    leases,
    pool,
    gateway,
    evidence,
    woodpecker,
    config,
    catalog,
    nodeImages,
    ...(agentIdentity != null ? { agentIdentity } : {}),
    ...(agentTaskDispatch != null ? { agentTaskDispatch } : {}),
  });

  // W01: the NEW versioned successor lane is not the frozen S0 application
  // action matcher. A missing signer/explicit tenant exposes only typed 503
  // and can NEVER reach K01; a bare CP service token is never identity.
  const successorVerifier = config.principalChannel != null
    ? createHmacApplicationAssertionVerifier({
        secret: config.principalChannel.secret,
        ...(config.principalChannel.keyId != null ? { keyId: config.principalChannel.keyId } : {}),
      })
    : undefined;
  const successorEndpoint = config.effectiveTenant != null
    ? createJobFromRevisionEndpoint({
        effectiveTenant: config.effectiveTenant,
        verifier: successorVerifier,
        jobs,
        now: clock,
      })
    : null;
  api.post(JOB_FROM_REVISION_INVOKE_PATH, async (req, reply) => {
    if (successorEndpoint == null) {
      return reply.status(503).send({
        ok: false, failure: { code: "unavailable", message: "successor effective tenant is not configured" },
      });
    }
    const result = await successorEndpoint.handle(req.body);
    if (result.ok) return reply.status(202).send(result);
    const codes = {
      invalid_request: 400,
      unauthenticated: 401,
      forbidden: 403,
      not_visible: 404,
      conflict: 409,
      unavailable: 503,
    } as const;
    return reply.status(codes[result.failure.code]).send(result);
  });

  // The ENV003 registry is still constructed by the pre-existing block below
  // from the effective environment service; the registry-bound services
  // (CHK002/RES001/RES002 + API002 gateway) compose right after it exists.
  const effectiveEnvironmentService = deps.environmentService ?? deps.environmentDomain?.environments ?? domainBase?.environments ?? undefined;
  const environmentAgents = effectiveEnvironmentService == null
    ? null
    : new EnvironmentAgentRegistry({
        store,
        environments: effectiveEnvironmentService,
        gate: config.gate ?? null,
        now: clock,
      });
  // Composition-Completion G5 (#220): the CP↔node dispatch bridge — the
  // registry's checkpoint dispatch seams (save capture / release capture /
  // restore install) deliver through the ENV003 command-channel machinery to
  // REAL node processes (agent-token authenticated bridge poll/result routes
  // registered below), bounded by a typed timeout refusal when no live node
  // claims the command. Armed before registerRoutes so the bridge routes are
  // part of the same registration surface.
  environmentAgents?.bridgeNodeCheckpointDispatch();
  if (deps.v06DeploymentDomain != null && environmentAgents != null) {
    // Strictly opt-in only for a pinned v0.6 deployment; other deployments
    // must not expose the Service RUNNING evidence ingestion endpoint.
    const v06Tenant = config.effectiveTenant!;
    environmentAgents.registerV06ServiceRunningPublisher((rawProof, token) => {
      const proof = V06RunningEvidenceSchema.safeParse(rawProof);
      if (!proof.success) return { state: "DENIED" as const };
      // A durable Environment owner row can lag a lease-expiry/reallocation.
      // Require the current *live* AllocationRef in CP Store as well, using
      // exactly the same lease/epoch identity that ENV003 uses for dispatch.
      try {
        const current = store.findLiveAllocation(
          "environment", proof.data.env_id, proof.data.generation,
        );
        const ref = current == null ? null : allocationRefFromRecord(current);
        if (ref?.kind !== "lease" || ref.lease_id !== proof.data.lease_id ||
            ref.epoch !== proof.data.epoch) return { state: "DENIED" as const };
      } catch { return { state: "DENIED" as const }; }
      try {
        const result = acceptV06AuthenticatedServiceRunning({
          proof: proof.data, token, tenant: v06Tenant, now: clock,
        }, { store, registry: environmentAgents });
        return result.state === "READY"
          ? { state: "READY", revision: result.revision }
          : { state: "DENIED" };
      } catch {
        // Store read outages are NOT a Service-health proof. Do not return
        // private SQLite/owner errors through the Agent HTTP response.
        return { state: "DENIED" as const };
      }
    });
  }
  environmentAgents?.registerRoutes(api, (authorization) => gateway.authenticate(authorization));

  // WIR001 phase 2: registry-bound owner services + the API002 application
  // gateway (POST /v1/application/invoke). Composed only when the domain was
  // composed here; an injected environmentDomain supplies its own gateway.
  const environmentDomain: ComposedEnvironmentDomain | null =
    deps.environmentDomain ??
    (domainBase != null && environmentAgents != null ? composeEnvironmentDomainServices({
      base: domainBase,
      registry: environmentAgents,
      ...(deps.v06DeploymentDomain != null ? { v06DeploymentDomain: deps.v06DeploymentDomain } : {}),
      ...(assertionVerifier != null ? { assertionVerifier } : {}),
    }) : null);
  if (environmentDomain != null) {
    registerApplicationRoutes(api, environmentDomain.applicationGateway);
  }

  const qualifiedBuildOwner =
    domainBase != null && deps.v06DeploymentDomain != null &&
    deps.v06QualifiedBuildHost != null &&
    environmentDomain?.capabilityStatus.build.enabled === true
      ? domainBase.runtimeRevisions
      : null;
  const serviceStartHandler =
    deps.v06DeploymentDomain != null && environmentAgents != null &&
    effectiveEnvironmentService != null && deps.v06ApprovedServiceProfile != null
      ? createV06ServiceStartCommand({
          store,
          environments: effectiveEnvironmentService,
          registry: environmentAgents,
          approvedProfile: deps.v06ApprovedServiceProfile,
          now: clock,
        })
      : null;
  const defaultV06Ports: V06CommandServicePorts = {
    commands: {
      // No operator-pinned profile registry / no ENV003 registry => no
      // executable Service command. Explicitly UNSUPPORTED, zero effects.
      ...(serviceStartHandler == null ? {} : { "service.setDesired": serviceStartHandler }),
      // Source-backed v0.6 Build only: RT003 owns Store/idempotency/READY,
      // N01's concrete Linux BuildKit holder gate is the ONLY build backend.
      // No N01 trusted host => no command handler => UNSUPPORTED/zero effects.
      ...(qualifiedBuildOwner != null
        ? {
            "build.submit": async ({ input, expected_revision, context }: {
              input: unknown;
              expected_revision: string | undefined;
              context: { effective_tenant: string; idempotency_key?: string };
            }) => {
              if (expected_revision != null) throw new Error("build.submit does not accept caller revision");
              const request = BuildRequestSchema.parse(input);
              if (request.source.tenant !== context.effective_tenant || context.idempotency_key == null) {
                throw new Error("build principal/idempotency not qualified");
              }
              if (qualifiedBuildOwner == null) throw new Error("v0.6 qualified Build owner unavailable");
              const record = await qualifiedBuildOwner.requestBuild({
                principal: { tenant: context.effective_tenant, isAdmin: false },
                requestKey: context.idempotency_key,
                request,
              });
              const result = {
                operation_id: record.operation_id,
                resource_ref: record.operation_id,
                observed_at: clock(),
              };
              switch (record.state) {
                case "READY":
                  return { ...result, phase: "COMPLETED" as const };
                case "FAILED":
                  return {
                    ...result, phase: "FAILED" as const,
                    error: { code: "OPERATION_FAILED" as const, safe_message: "operation failed" as const },
                  };
                case "PUBLICATION_AMBIGUOUS":
                  return {
                    ...result, phase: "AMBIGUOUS" as const,
                    error: { code: "AMBIGUOUS" as const, safe_message: "provider state unknown" as const },
                  };
                default:
                  return { ...result, phase: "RUNNING" as const };
              }
            },
          }
        : {}),
      "job.submit": async ({ input, context }) => {
        const spec = JobSpecSchema.parse(input);
        if (spec.job.tenant !== context.effective_tenant) {
          throw new Error("job tenant does not match effective deployment tenant");
        }
        const { job } = jobs.submit(spec);
        return {
          operation_id: job.job_id,
          phase: "ADMITTED",
          resource_ref: job.job_id,
          observed_at: clock(),
        };
      },
      "job.cancel": async ({ input, context }) => {
        const parsed = z.object({ job_id: z.string().min(1).max(128) }).strict().parse(input);
        const prior = jobs.get(parsed.job_id);
        if (prior.spec.job.tenant !== context.effective_tenant) {
          throw new Error("job is not visible in effective deployment tenant");
        }
        const job = jobs.cancel(parsed.job_id);
        return {
          operation_id: job.job_id,
          phase: "ADMITTED",
          resource_ref: job.job_id,
          observed_at: clock(),
        };
      },
    },
    queries: {
      // CJ1 read-only step: the same RT003 Store owner serves HTTP and MCP.
      // Never expose operation_token, request/source, backend_result, raw
      // error, private log/evidence refs or caller-supplied tenant selection.
      "build.status": async ({ resource_ref, context }) => {
        if (resource_ref == null) throw new Error("build.status requires resource_ref");
        const operation = store.getBuildOperation(resource_ref);
        if (operation == null || operation.tenant !== context.effective_tenant) return null;
        // Only independently-verified, durable RT003 READY publication may
        // become a JobSpec.runtime {image,digest}; never the raw BuildKit
        // backend result, an unverified registry push or a private build token.
        const revisions = operation.state === "READY"
          ? store.listRevisions(context.effective_tenant).filter((revision) =>
              revision.tenant === context.effective_tenant &&
              revision.build_id === operation.operation_id &&
              revision.state === "READY" &&
              revision.publication.complete === true &&
              revision.publication.platform_verified === true &&
              revision.repository != null && revision.manifest_digest != null)
          : [];
        const ready = revisions.length === 1 ? revisions[0] : undefined;
        return {
          operation_id: operation.operation_id,
          phase: operation.state,
          created_at: operation.created_at,
          updated_at: operation.updated_at,
          ...(ready != null ? {
            revision_id: ready.revision_id,
            runtime_ref: { image: ready.repository, digest: ready.manifest_digest },
          } : {}),
        };
      },
      "job.status": async ({ resource_ref, context }) => {
        if (resource_ref == null) throw new Error("job.status requires resource_ref");
        const job = jobs.get(resource_ref);
        if (job.spec.job.tenant !== context.effective_tenant) throw new Error("job not visible");
        return { job };
      },
      "job.logs": async ({ resource_ref, context }) => {
        if (resource_ref == null) throw new Error("job.logs requires resource_ref");
        const job = jobs.get(resource_ref);
        if (job.spec.job.tenant !== context.effective_tenant) throw new Error("job not visible");
        return { logs: store.listLogs(resource_ref) };
      },
      "environment.status": async ({ resource_ref, context }) => {
        if (resource_ref == null || environmentDomain == null) return null;
        return environmentDomain.environments.get(
          { tenant: context.effective_tenant, isAdmin: false },
          resource_ref,
        ) ?? null;
      },
      "service.status": async ({ resource_ref, context }) => {
        if (resource_ref == null) return null;
        return store.getV06ProductRecord({
          effective_tenant: context.effective_tenant,
          record_kind: "service",
          record_id: resource_ref,
        }) ?? null;
      },
      "exposure.status": async ({ resource_ref, context }) => {
        if (resource_ref == null) return null;
        return store.getV06ProductRecord({
          effective_tenant: context.effective_tenant,
          record_kind: "exposure",
          record_id: resource_ref,
        }) ?? null;
      },
    },
  };
  const v06CommandService = deps.v06DeploymentDomain == null
    ? null
    : createV06CommandService({
        deployment: deps.v06DeploymentDomain,
        ports: {
          commands: { ...defaultV06Ports.commands, ...deps.v06CommandPorts?.commands },
          queries: { ...defaultV06Ports.queries, ...deps.v06CommandPorts?.queries },
        },
      });
  const v06IngressCurrentness =
    deps.v06DeploymentDomain == null || environmentAgents == null
      ? null
      : createV06IngressCurrentnessReader({
          domain: deps.v06DeploymentDomain,
          store,
          registry: environmentAgents,
        });
  const rawV06IngressGuard =
    v06IngressCurrentness == null || deps.v06CellIngressIdentity == null
      ? null
      : createV06CellIngressGuard({
          approved_cell_ingress_identity: deps.v06CellIngressIdentity,
          currentness: v06IngressCurrentness,
          now: clock,
        });
  const v06IngressGuard = rawV06IngressGuard == null ? null : {
    admitAuthenticated: (route: unknown) => rawV06IngressGuard.admit(route, {
      authenticated_principal: true, private_network: false,
    }),
    admitPrivate: (route: unknown) => rawV06IngressGuard.admit(route, {
      authenticated_principal: false, private_network: true,
    }),
    admitPublic: (route: unknown) => rawV06IngressGuard.admit(route, {
      authenticated_principal: false, private_network: false,
    }),
    revalidateAuthenticated: (route: unknown) => rawV06IngressGuard.revalidateStream(route, {
      authenticated_principal: true, private_network: false,
    }),
    revalidatePrivate: (route: unknown) => rawV06IngressGuard.revalidateStream(route, {
      authenticated_principal: false, private_network: true,
    }),
    revalidatePublic: (route: unknown) => rawV06IngressGuard.revalidateStream(route, {
      authenticated_principal: false, private_network: false,
    }),
  };
  // SSH S1: only fully qualified trusted operator composition enables
  // issuance. No user-provided target, public listener or SSH side-effect.
  let v06SshGrantService: ReturnType<typeof createV06SshGrantService> | null = null;
  if (deps.v06SshGateway != null) {
    const trusted = deps.v06SshGateway;
    const securityDomain = deps.v06DeploymentDomain;
    if (securityDomain == null || environmentAgents == null ||
        config.effectiveTenant == null ||
        securityDomain.tenant !== config.effectiveTenant) {
      throw new EcfError("validation", "SSH Gateway requires current trusted CP deployment/ENV003 authority");
    }
    const reader = createV06SshCurrentnessReader({
      domain: {
        effective_tenant: config.effectiveTenant,
        deployment_id: securityDomain.deployment_id,
      },
      store, registry: environmentAgents, resolver: trusted.resolver,
    });
    v06SshGrantService = createV06SshGrantService({
      deployment: securityDomain, gateway: trusted.gateway,
      store, reader, canAccessInstance: trusted.canAccessInstance,
      isClientGatewayKeyApproved: trusted.isClientGatewayKeyApproved,
      isPrincipalCurrent: trusted.isPrincipalCurrent, now: clock,
      ...(trusted.newGrantId == null ? {} : { newGrantId: trusted.newGrantId }),
      ...(deps.v06SshGrantFence == null ? {} : { fenceRevokedGrant: deps.v06SshGrantFence }),
    });
  }
  const workerSsh = deps.workerSshGateway == null ? null : createWorkerSshBridge({
    domain: deps.v06DeploymentDomain!,
    store,
    leases,
    gatewayHostKeys: gateway,
    config: deps.workerSshGateway,
    now: clock,
    ...(deps.v06SshGateway?.newGrantId == null ? {} : { newGrantId: deps.v06SshGateway.newGrantId }),
    ...(deps.v06SshGrantFence == null ? {} : { fenceRevokedGrant: deps.v06SshGrantFence }),
  });
  // CJ7: a qualified trusted operator can EXPLICITLY invoke publish() through
  // the existing CP Store/ENV003 authority; no automatic tunnel/provider
  // side effects at boot and no command surface offered to application clients.
  let v06OperatorExposure: ReturnType<typeof createV06OperatorExposurePublisher> | null = null;
  if (deps.v06OperatorExposure != null) {
    const trusted = deps.v06OperatorExposure;
    if (deps.v06DeploymentDomain == null || environmentAgents == null ||
        config.effectiveTenant == null || deps.v06CellIngressIdentity == null ||
        trusted.approval.effective_tenant !== config.effectiveTenant ||
        trusted.approval.effective_tenant !== deps.v06DeploymentDomain.tenant ||
        trusted.approval.deployment_id !== deps.v06DeploymentDomain.deployment_id ||
        trusted.approval.approved_cell_ingress_identity !== deps.v06CellIngressIdentity) {
      throw new EcfError("validation", "operator Exposure approval is not bound to trusted CP identity");
    }
    v06OperatorExposure = createV06OperatorExposurePublisher({
      store, registry: environmentAgents,
      approval: trusted.approval,
      ensureVerifiedOperatorIngress: trusted.ensureVerifiedOperatorIngress,
      now: clock,
    });
  }
  // CJ7: only an explicitly trusted operator can bind the private
  // loopback adapter. No public/Worker port, no ingress on legacy deployments.
  // Bind the nullable domain exactly once so TS narrows the tenant property
  // at the composition site, not only the optional deps access.
  const operatorDomain = deps.v06DeploymentDomain;
  const operatorRuntime =
    operatorDomain?.tenant != null && environmentAgents != null &&
    deps.v06CellIngressIdentity != null && deps.v06OperatorLoopback != null
      ? createV06OperatorIngressRuntime({
          deployment: {
            tenant: operatorDomain.tenant,
            deployment_id: operatorDomain.deployment_id,
          },
          approved_cell_ingress_identity: deps.v06CellIngressIdentity,
          operator_bearer_secret: deps.v06OperatorLoopback.operator_bearer_secret,
          resolveApprovedPrivateTarget: deps.v06OperatorLoopback.resolveApprovedPrivateTarget,
          ...(deps.v06OperatorLoopback.verifiedCaller == null
            ? {} : { verifiedCaller: deps.v06OperatorLoopback.verifiedCaller }),
          store, registry: environmentAgents, now: clock,
          ...(deps.v06OperatorLoopback.streamRecheckMs != null
            ? { streamRecheckMs: deps.v06OperatorLoopback.streamRecheckMs } : {}),
        })
      : null;
  let operatorLoopbackListening = false;
  let operatorLoopbackClosing = false;
  let operatorBindPending: Promise<number> | null = null;
  const v06OperatorIngress = operatorRuntime == null ? null : {
    async listenLoopback(port: number): Promise<number> {
      if (operatorLoopbackClosing || operatorLoopbackListening ||
          operatorBindPending != null) {
        throw new EcfError("conflict", "operator loopback already bound or shutting down");
      }
      // A concurrent CP close must await this exact async bind before store
      // teardown. No orphaned loopback sockets on shutdown races.
      const pending = operatorRuntime.listenLoopback(port);
      operatorBindPending = pending;
      try {
        const bound = await pending;
        operatorLoopbackListening = true;
        if (operatorLoopbackClosing) {
          throw new EcfError("conflict", "operator loopback shutting down");
        }
        return bound;
      } finally {
        if (operatorBindPending === pending) operatorBindPending = null;
      }
    },
    address: () => operatorRuntime.address(),
  };
  if (v06CommandService != null && deps.v06DeploymentDomain != null) {
    registerV06CommandRoutes(api, {
      service: v06CommandService,
      domain: deps.v06DeploymentDomain,
      verifier: assertionVerifier,
    });
  }

  const timers: ReturnType<typeof setInterval>[] = [];
  const errors: { loop: string; error: unknown; at: string }[] = [];
  const loop = (name: string, ms: number, fn: () => Promise<unknown> | unknown): void => {
    timers.push(
      setInterval(() => {
        void Promise.resolve()
          .then(fn)
          .catch((error: unknown) => {
            errors.push({ loop: name, error, at: clock() });
            if (errors.length > 100) errors.shift();
          });
      }, ms),
    );
  };

  const stop = (): void => {
    for (const t of timers) clearInterval(t);
    timers.length = 0;
  };

  return {
    api,
    store,
    jobs,
    leases,
    pool,
    scheduler,
    gateway,
    environmentAgents,
    environmentDomain,
    v06CommandService,
    v06IngressCurrentness,
    v06SshGrantService,
    workerSsh,
    agentBoot,
    agentIdentity: agentIdentity ?? null,
    agentTaskDispatch: agentTaskDispatch ?? null,
    v06OperatorExposure,
    v06OperatorIngress,
    v06IngressGuard,
    sweeper,
    evidence,
    woodpecker,
    catalog,
    nodeImages,
    nodeImageOperations,
    config,
    loopErrors: errors,
    start(): void {
      if (timers.length > 0) return;
      loop("scheduler", config.intervals.schedulerMs, () => scheduler.tick());
      loop("renew", config.intervals.renewMs, () => leases.renewDue());
      loop("observe", config.intervals.observeMs, () => leases.observeAll());
      loop("sweeper", config.intervals.sweeperMs, () => sweeper.tick());
      // §15: cancel flags whose owning agent isn't consuming them (pending
      // assignment behind a busy/absent agent, dead owner) — see gateway.
      loop("cancel-reaper", config.intervals.schedulerMs, () => gateway.reapCancellations(clock()));
      // v0.6: bound unadmitted OCI wait and reconcile undelivered jobs whose
      // elastic lease was released by the sweeper. No legacy lane is affected.
      loop("oci-pending-reaper", config.intervals.schedulerMs, () => gateway.reapUndeliveredOci(clock()));
      loop("pool", config.intervals.poolMs, () => pool.checkStaleness());
      if (catalog) loop("catalog", config.intervals.catalogMs, () => catalog.refreshIfDue());
    },
    stop,
    async close(): Promise<void> {
      stop();
      operatorLoopbackClosing = true;
      // Wait for any in-flight asynchronous bind before tearing down the
      // G01 backing Store. A concurrent listener cannot be orphaned.
      try {
        await workerSsh?.close();
        const pending = operatorBindPending;
        if (pending != null) {
          try { await pending; }
          catch { /* A failed bind has no listening socket to drain. */ }
        }
        if (operatorRuntime != null && operatorLoopbackListening) {
          operatorLoopbackListening = false;
          await operatorRuntime.close();
        }
      } finally {
        try { await api.close(); }
        finally { store.close(); }
      }
    },
  };
}
