/**
 * createControlPlane — composition root for the ECF control plane (§6, §21 M2).
 * Wires store + services + HTTP API and owns the background loops (scheduler
 * tick, lease renew/observe, sweeper, pool staleness, catalog refresh).
 *
 * Tests drive the exposed tick methods directly for determinism; start() is
 * for production/CLI use.
 */
import type { FastifyInstance } from "fastify";
import { signAgentToken } from "@ecf/contracts";
import type {
  LeaseEngine,
  OfferEngine,
  Provider,
  RuntimeRef,
  RuntimeRevision,
  RuntimeRevisionExecutionIdentity,
  StorageBackend,
  StorageCredentials,
} from "@ecf/contracts";
import { createApi } from "./api.ts";
import { AgentGateway } from "./agent-gateway.ts";
import { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";
import type { EnvironmentService } from "./environments.ts";
import { composeEnvironmentDomainBase, composeEnvironmentDomainServices } from "./composition.ts";
import type { ComposedEnvironmentDomain } from "./composition.ts";
import { registerApplicationRoutes, createHmacApplicationAssertionVerifier } from "./application-gateway.ts";
import { createJobFromRevisionEndpoint, JOB_FROM_REVISION_INVOKE_PATH } from "./job-from-revision-endpoint.ts";
import type { StorageCredentialsFactory } from "./agent-gateway.ts";
import { CatalogService } from "./catalog.ts";
import type { CatalogRefresher } from "./catalog.ts";
import { ControlPlaneConfigSchema, NodeImageRegistry, addSeconds, defaultClock } from "./config.ts";
import type { Clock, ControlPlaneConfig } from "./config.ts";
import { EvidenceService } from "./evidence.ts";
import { JobService } from "./jobs.ts";
import { LeaseManager } from "./leases.ts";
import { PoolManager } from "./pool.ts";
import { Scheduler } from "./scheduler.ts";
import { SqliteStore } from "./store/sqlite.ts";
import type { Store } from "./store/sqlite.ts";
import { Sweeper } from "./sweeper.ts";
import { WoodpeckerService } from "./woodpecker.ts";

export interface ControlPlaneDeps {
  /** Offer collection/ranking/stock (implemented by @ecf/spotpick). */
  offerEngine: OfferEngine;
  /** Lease lifecycle against real providers. */
  leaseEngine: LeaseEngine;
  /** Registered providers; GC-capable ones feed the sweeper (§17.5). */
  providers?: Provider[];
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
  sweeper: Sweeper;
  evidence: EvidenceService;
  woodpecker: WoodpeckerService;
  catalog: CatalogService | undefined;
  nodeImages: NodeImageRegistry;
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
  const clock = deps.clock ?? defaultClock;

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
  const leases = new LeaseManager({
    store,
    engine: deps.leaseEngine,
    jobs,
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
    },
    storageCredentialsFactory: deps.storageCredentialsFactory ?? defaultStorageCredentialsFactory(config, clock),
    runtimeRegistry: deps.runtimeRegistry ?? domainBase?.runtimeRegistry,
    runtimeIdentityRegistry: deps.runtimeIdentityRegistry ?? domainBase?.runtimeIdentityRegistry,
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

  const api = createApi({ store, jobs, leases, pool, gateway, evidence, woodpecker, config, catalog, nodeImages });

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
  environmentAgents?.registerRoutes(api, (authorization) => gateway.authenticate(authorization));

  // WIR001 phase 2: registry-bound owner services + the API002 application
  // gateway (POST /v1/application/invoke). Composed only when the domain was
  // composed here; an injected environmentDomain supplies its own gateway.
  const environmentDomain: ComposedEnvironmentDomain | null =
    deps.environmentDomain ??
    (domainBase != null && environmentAgents != null ? composeEnvironmentDomainServices({ base: domainBase, registry: environmentAgents }) : null);
  if (environmentDomain != null) {
    registerApplicationRoutes(api, environmentDomain.applicationGateway);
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
    sweeper,
    evidence,
    woodpecker,
    catalog,
    nodeImages,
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
      loop("pool", config.intervals.poolMs, () => pool.checkStaleness());
      if (catalog) loop("catalog", config.intervals.catalogMs, () => catalog.refreshIfDue());
    },
    stop,
    async close(): Promise<void> {
      stop();
      await api.close();
      store.close();
    },
  };
}
