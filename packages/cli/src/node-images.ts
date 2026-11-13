/**
 * NodeImageAdminHandle implementation for the admin console: bakes cloud
 * machine images from RUNNING elastic instances (AC5 node images) entirely
 * from the admin UI.
 *
 * Flow: lease instance → provider CreateImage (async) → poll imageStatus
 * (~10s, 30min budget) → on Available, register the NodeImageRevision in the
 * control plane's registry and activate it — elastic VMs boot from it on the
 * next placement, no restart needed.
 *
 * Registry access is injected so BOTH compositions work:
 *  - `ecf admin --dev`: the in-process registry object (direct).
 *  - `ecf admin` (standalone): the CP's /v1/node-images REST endpoints
 *    (async over HTTP; surfaced through the sync Admin handle via a cache
 *    refreshed in the background after each page view/write).
 *
 * Lives in the CLI (composition root §21) — only it may import provider types.
 */
import { createHash } from "node:crypto";
import { EcfError, NodeImageRevisionSchema, LaunchSpecSchema, ComputeLeaseSchema, nowIso } from "@ecf/contracts";
import type { ImageBakingProvider, NodeImageRevision, Provider } from "@ecf/contracts";
import type { NodeImageAdminHandle, NodeImageBuild } from "@ecf/admin";

const POLL_INTERVAL_MS = 10_000;
const POLL_BUDGET_MS = 30 * 60_000;
const HTTP_REFRESH_MS = 5_000;

/** Sync registry surface the Admin handle reads (direct or HTTP-cached). */
export interface NodeImageRegistryClient {
  list(): NodeImageRevision[];
  activeRevisionId(): string | null;
  register(revision: NodeImageRevision, activate: boolean): void;
}

/** In-process registry (dev composition: the CP object itself). */
export function localRegistryClient(registry: {
  list(): readonly NodeImageRevision[];
  activeRevisionId(): string | null;
  register(revision: NodeImageRevision, activate: boolean): void;
}): NodeImageRegistryClient {
  // Delegate per method: `{ ...registry }` only copies own enumerable data
  // fields, so prototype methods of the CP NodeImageRegistry class instance
  // (register/activeRevisionId) would be silently dropped.
  return {
    list: () => [...registry.list()],
    activeRevisionId: () => registry.activeRevisionId(),
    register: (revision, activate) => registry.register(revision, activate),
  };
}

/** HTTP registry client (standalone admin → CP /v1/node-images, cached). */
export function httpRegistryClient(cpUrl: string, adminToken: string): NodeImageRegistryClient {
  const base = cpUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = adminToken ? { authorization: `Bearer ${adminToken}` } : {};
  let revisions: NodeImageRevision[] = [];
  let active: string | null = null;
  let fetchedAt = 0;
  let inflight = false;
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const resp = await fetch(base + path, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!resp.ok) {
      const err = (await resp.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new EcfError("provider_error", `control plane ${resp.status} on ${method} ${path}: ${err.error?.message ?? ""}`);
    }
    return (await resp.json()) as T;
  };
  const refresh = (): void => {
    if (inflight || Date.now() - fetchedAt < HTTP_REFRESH_MS) return;
    inflight = true;
    void call<{ revisions: NodeImageRevision[]; active: string | null }>("GET", "/v1/node-images")
      .then((r) => {
        revisions = r.revisions ?? [];
        active = r.active ?? null;
        fetchedAt = Date.now();
      })
      .catch(() => undefined)
      .finally(() => {
        inflight = false;
      });
  };
  refresh();
  return {
    list() {
      refresh();
      return revisions;
    },
    activeRevisionId() {
      refresh();
      return active;
    },
    register(revision, activate) {
      fetchedAt = 0; // force re-fetch
      void call("POST", "/v1/node-images/register", { revision, activate })
        .then(() => {
          active = activate ? revision.revision_id : active;
          if (!revisions.some((r) => r.revision_id === revision.revision_id)) revisions = [...revisions, revision];
        })
        .catch((err) => {
          throw err instanceof Error ? err : new EcfError("provider_error", String(err));
        });
    },
  };
}

function isImageBakingProvider(p: unknown): p is ImageBakingProvider {
  const candidate = p as ImageBakingProvider | undefined;
  return typeof candidate?.createImageFromInstance === "function" &&
    typeof candidate.imageStatus === "function" &&
    typeof candidate.imageDetails === "function";
}

// ---------------------------------------------------------------------------
// M03 (#657): journal-backed image operations port. The dev composition
// injects the CP NodeImageOperations service bound to the effective tenant;
// when absent (standalone HTTP admin — no journal endpoint yet), this handle
// keeps its legacy in-memory build bookkeeping. The journal is the durable
// authority for image build create/status/list and the ONLY path that
// publishes READY revisions when injected.
// ---------------------------------------------------------------------------

export type NodeImageJournalStatus = "PENDING" | "RUNNING" | "OUTCOME_UNKNOWN" | "SUCCEEDED" | "FAILED";

export interface NodeImageJournalOperation {
  op_id: string;
  request_key: string;
  status: NodeImageJournalStatus;
  /** Capability proof for guarded transitions; persisted for safe recovery. */
  operation_token?: string;
  input?: { provider?: string; region?: string; image_name?: string; instance_id?: string; base_revision_id?: string | null; zone?: string; script?: string; wait_seconds?: number } | null;
  output?: { revision_id?: string; image_id?: string; instance_id?: string } | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface NodeImageJournalPort {
  listImageBuilds(): NodeImageJournalOperation[];
  createImageBuild(requestKey: string, input: unknown): { kind: "created" | "replay"; operation: NodeImageJournalOperation };
  startImageBuild(opId: string, operationToken: string): void;
  recordProviderResult(opId: string, operationToken: string, result: { image_id?: string; instance_id?: string }): void;
  markImageBuildOutcomeUnknown(opId: string, operationToken: string, reason: string): void;
  failImageBuild(opId: string, operationToken: string, reason: string): void;
  publishImageReady(opId: string, operationToken: string, revision: NodeImageRevision, activate: boolean): void;
}

interface NodeImageOperationsService {
  listImageBuilds(query: { tenant?: string }): Array<{
    op_id: string;
    request_key: string;
    operation_token: string;
    status: NodeImageJournalStatus;
    input: unknown;
    output: unknown | null;
    error: string | null;
    created_at: string;
    updated_at: string;
  }>;
  createImageBuild(input: { tenant: string; requestKey: string; input: unknown }): {
    kind: "created" | "replay";
    operation: {
      op_id: string;
      request_key: string;
      operation_token: string;
      status: NodeImageJournalStatus;
      input: unknown;
      output: unknown | null;
      error: string | null;
      created_at: string;
      updated_at: string;
    };
  };
  startImageBuild(input: { tenant: string; opId: string; operationToken: string }): unknown;
  recordImageBuildProviderResult(input: { tenant: string; opId: string; operationToken: string; imageId?: string; instanceId?: string }): unknown;
  markImageBuildOutcomeUnknown(input: { tenant: string; opId: string; operationToken: string; reason: string }): unknown;
  failImageBuild(input: { tenant: string; opId: string; operationToken: string; reason: string }): unknown;
  publishImageReady(input: { tenant: string; opId: string; operationToken: string; revision: NodeImageRevision; activate: boolean }): unknown;
}

/** Bind the CP journal to the deployment's trusted effective tenant once. */
export function createNodeImageJournalPort(
  operations: NodeImageOperationsService,
  tenant: string | null | undefined,
): NodeImageJournalPort {
  if (tenant == null || tenant.trim() === "") {
    throw new EcfError("validation", "M03 image operations require a configured effective tenant");
  }
  const snapshot = (operation: ReturnType<NodeImageOperationsService["createImageBuild"]>["operation"]): NodeImageJournalOperation => {
    const input = operation.input != null && typeof operation.input === "object"
      ? operation.input as Record<string, unknown>
      : {};
    const output = operation.output != null && typeof operation.output === "object"
      ? operation.output as Record<string, unknown>
      : {};
    return {
      op_id: operation.op_id,
      request_key: operation.request_key,
      status: operation.status,
      operation_token: operation.operation_token,
      input: {
        ...(typeof input["provider"] === "string" ? { provider: input["provider"] } : {}),
        ...(typeof input["region"] === "string" ? { region: input["region"] } : {}),
        ...(typeof input["image_name"] === "string" ? { image_name: input["image_name"] } : {}),
        ...(typeof input["instance_id"] === "string" ? { instance_id: input["instance_id"] } : {}),
      },
      output: {
        ...(typeof output["revision_id"] === "string" ? { revision_id: output["revision_id"] } : {}),
        ...(typeof output["image_id"] === "string" ? { image_id: output["image_id"] } : {}),
        ...(typeof output["instance_id"] === "string" ? { instance_id: output["instance_id"] } : {}),
      },
      error: operation.error,
      created_at: operation.created_at,
      updated_at: operation.updated_at,
    };
  };
  return {
    listImageBuilds: () => operations.listImageBuilds({ tenant }).map(snapshot),
    createImageBuild: (requestKey, input) => {
      const result = operations.createImageBuild({ tenant, requestKey, input });
      return { kind: result.kind, operation: snapshot(result.operation) };
    },
    startImageBuild: (opId, operationToken) => {
      operations.startImageBuild({ tenant, opId, operationToken });
    },
    recordProviderResult: (opId, operationToken, result) => {
      operations.recordImageBuildProviderResult({
        tenant, opId, operationToken,
        ...(result.image_id === undefined ? {} : { imageId: result.image_id }),
        ...(result.instance_id === undefined ? {} : { instanceId: result.instance_id }),
      });
    },
    markImageBuildOutcomeUnknown: (opId, operationToken, reason) => {
      operations.markImageBuildOutcomeUnknown({ tenant, opId, operationToken, reason });
    },
    failImageBuild: (opId, operationToken, reason) => {
      operations.failImageBuild({ tenant, opId, operationToken, reason });
    },
    publishImageReady: (opId, operationToken, revision, activate) => {
      operations.publishImageReady({ tenant, opId, operationToken, revision, activate });
    },
  };
}

const JOURNAL_BUILD_STATE: Record<NodeImageJournalStatus, NodeImageBuild["state"]> = {
  PENDING: "creating",
  RUNNING: "creating",
  OUTCOME_UNKNOWN: "creating",
  SUCCEEDED: "available",
  FAILED: "failed",
};

function journalOperationToBuild(
  operation: NodeImageJournalOperation,
  revisions: readonly NodeImageRevision[] = [],
): NodeImageBuild {
  const revisionId = operation.output?.revision_id ?? null;
  const revision = revisionId == null ? undefined : revisions.find((item) => item.revision_id === revisionId);
  const provider = operation.input?.provider ?? "";
  const region = operation.input?.region ?? "";
  const image = revision?.images.find((item) => item.provider === provider && item.region === region);
  return {
    id: operation.op_id,
    provider,
    region,
    instance_id: operation.output?.instance_id ?? operation.input?.instance_id ?? "",
    name: operation.input?.image_name ?? operation.request_key,
    image_id: operation.output?.image_id ?? image?.image_id ?? null,
    state: JOURNAL_BUILD_STATE[operation.status],
    error: operation.status === "OUTCOME_UNKNOWN" ? (operation.error ?? "outcome unknown — re-check pending") : operation.error,
    started_at: operation.created_at,
    revision_id: revisionId,
  };
}

function imageBuildRequestKey(prefix: string, identity: readonly unknown[]): string {
  const digest = createHash("sha256").update(JSON.stringify(identity), "utf8").digest("hex");
  return `${prefix}:${digest}`;
}

export function createNodeImageAdmin(
  deps: {
    registry: NodeImageRegistryClient;
    getProvider: (name: string) => Provider | undefined;
    imagePolicy?: "legacy" | "v06_qualified";
    /** M03 (#657): journal port — image build status/list and verified READY publication. */
    operations?: NodeImageJournalPort;
  },
  log: (msg: string) => void,
): NodeImageAdminHandle {
  const builds = new Map<string, NodeImageBuild>();
  const toInfo = (r: NodeImageRevision) => ({
    revision_id: r.revision_id,
    created_at: r.created_at,
    build_source: r.build_source,
    notes: r.notes,
    images: r.images.map((i) => ({ provider: i.provider, region: i.region, image_id: i.image_id })),
  });
  const claimJournalBuild = (requestKey: string, input: unknown) => {
    if (!deps.operations) throw new EcfError("internal", "image journal is not configured");
    const { operation } = deps.operations.createImageBuild(requestKey, input);
    const build = journalOperationToBuild(operation, deps.registry.list());
    if (operation.status === "SUCCEEDED" && build.revision_id == null) {
      throw new EcfError("internal", "SUCCEEDED image build has no durable revision identity");
    }
    if (operation.status === "PENDING") {
      const token = operation.operation_token;
      if (!token) throw new EcfError("internal", "journal operation is missing its capability token");
      // CAS winner alone may perform the external provider action. Replayed
      // RUNNING/OUTCOME_UNKNOWN operations are read-only and never redispatched.
      deps.operations.startImageBuild(operation.op_id, token);
      return { operation, build, dispatch: true };
    }
    return { operation, build, dispatch: false };
  };
  const markJournalUnknown = (operation: NodeImageJournalOperation, reason: string): void => {
    if (!deps.operations || !operation.operation_token) return;
    try {
      deps.operations.markImageBuildOutcomeUnknown(operation.op_id, operation.operation_token, reason);
    } catch (err) {
      log(`[node-image] journal uncertainty transition failed for ${operation.op_id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const failJournalBuild = (operation: NodeImageJournalOperation, reason: string): void => {
    if (!deps.operations || !operation.operation_token) return;
    deps.operations.failImageBuild(operation.op_id, operation.operation_token, reason);
  };
  const publishJournalRevision = (
    operation: NodeImageJournalOperation,
    revision: NodeImageRevision,
    activate: boolean,
  ): void => {
    if (!deps.operations || !operation.operation_token) {
      throw new EcfError("internal", "image journal publication is missing its capability token");
    }
    deps.operations.publishImageReady(operation.op_id, operation.operation_token, revision, activate);
    // The atomic Store publication is durable; this idempotent call refreshes
    // the process-local placement registry (and its persistence hook).
    deps.registry.register(revision, activate);
  };

  const pollJournaledImage = async (
    operation: NodeImageJournalOperation,
    build: NodeImageBuild,
    provider: ImageBakingProvider,
    imageId: string,
    buildSource: string,
    notes: string,
  ): Promise<void> => {
    const deadline = Date.now() + POLL_BUDGET_MS;
    for (;;) {
      await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      if (Date.now() > deadline) {
        const reason = `构建超时（>${POLL_BUDGET_MS / 60000} 分钟），请在云控制台确认 ${imageId} 状态`;
        markJournalUnknown(operation, reason);
        build.error = reason;
        log(`[node-image] journal build ${build.id} timed out`);
        return;
      }
      let status: Awaited<ReturnType<ImageBakingProvider["imageStatus"]>>;
      try {
        status = await provider.imageStatus({ region: build.region, imageId });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        markJournalUnknown(operation, reason);
        build.error = reason;
        log(`[node-image] journal build ${build.id} status became unknown: ${reason}`);
        return;
      }
      if (status === "creating") continue;
      if (status === "failed") {
        const reason = `云侧构建失败（${imageId}）`;
        try {
          failJournalBuild(operation, reason);
        } catch (err) {
          log(`[node-image] journal failure transition failed for ${operation.op_id}: ${err instanceof Error ? err.message : String(err)}`);
        }
        build.state = "failed";
        build.error = reason;
        log(`[node-image] journal build ${build.id} failed`);
        return;
      }
      if (status === "available") {
        const revision = NodeImageRevisionSchema.parse({
          revision_id: build.name,
          created_at: new Date().toISOString(),
          build_source: buildSource,
          images: [{ provider: build.provider, region: build.region, image_id: imageId }],
          notes,
        });
        try {
          publishJournalRevision(operation, revision, true);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          markJournalUnknown(operation, reason);
          build.error = reason;
          log(`[node-image] journal publication is uncertain for ${build.id}: ${reason}`);
          return;
        }
        build.state = "available";
        build.revision_id = revision.revision_id;
        build.error = null;
        log(`[node-image] journal build ${build.id}: ${imageId} available → revision ${revision.revision_id} activated`);
        return;
      }
    }
  };

  return {
    revisions() {
      return deps.registry.list().map(toInfo);
    },

    activeRevisionId(): string | null {
      return deps.registry.activeRevisionId();
    },

    builds(): NodeImageBuild[] {
      if (deps.operations) {
        // M03: the durable journal is the build bookkeeping authority.
        const revisions = deps.registry.list();
        return deps.operations.listImageBuilds().map((operation) => journalOperationToBuild(operation, revisions));
      }
      return [...builds.values()].sort((a, b) => b.started_at.localeCompare(a.started_at));
    },

    async register(input: { provider: string; region: string; image_id: string; notes?: string; activate?: boolean }): Promise<ReturnType<NodeImageAdminHandle["revisions"]>[number]> {
      if (deps.imagePolicy === "v06_qualified" && !deps.operations) {
        throw new EcfError("validation", "v0.6 requires the durable CP image journal; standalone Admin cannot register images without a journal binding");
      }
      if (deps.imagePolicy === "v06_qualified" && input.activate !== false) {
        throw new EcfError("validation", "v0.6 forbids manual or unqualified global image activation");
      }
      if (!deps.getProvider(input.provider)) throw new EcfError("not_found", `provider ${input.provider} 未注册`);
      const createRevision = () => NodeImageRevisionSchema.parse({
        revision_id: `ni-${input.provider}-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${input.image_id.slice(-6).replace(/[^a-zA-Z0-9]/g, "")}`,
        created_at: new Date().toISOString(),
        build_source: "manual",
        images: [{ provider: input.provider, region: input.region, image_id: input.image_id }],
        notes: input.notes ?? "",
      });
      if (deps.operations) {
        const { operation } = deps.operations.createImageBuild(
          `register:${input.provider}:${input.region}:${input.image_id}`,
          { provider: input.provider, region: input.region, build_kind: "instance_capture", note: input.notes ?? "" },
        );
        if (operation.status === "SUCCEEDED") {
          const revisionId = operation.output?.revision_id;
          const existing = revisionId == null
            ? undefined
            : deps.registry.list().find((candidate) => candidate.revision_id === revisionId);
          if (!existing) {
            throw new EcfError("conflict", "successful image registration replay has no matching published revision");
          }
          // A terminal replay returns the original immutable revision. Never
          // synthesize a new date-based revision or re-register its payload.
          return toInfo(existing);
        }
        if (operation.status === "FAILED") {
          throw new EcfError("conflict", operation.error ?? "image registration operation already failed");
        }
        const token = operation.operation_token;
        if (!token) throw new EcfError("internal", "journal operation is missing its capability token");
        if (operation.status === "PENDING") deps.operations.startImageBuild(operation.op_id, token);
        const revision = createRevision();
        deps.operations.publishImageReady(operation.op_id, token, revision, input.activate !== false);
        // The atomic Store publication is already durable; registry.register is
        // idempotent and refreshes this process-local placement view.
        deps.registry.register(revision, input.activate !== false);
        log(`[node-image] journal published ${input.provider}/${input.region} ${input.image_id} → revision ${revision.revision_id}${input.activate !== false ? " (active)" : ""}`);
        return toInfo(revision);
      }
      const revision = createRevision();
      deps.registry.register(revision, input.activate !== false);
      log(`[node-image] registered ${input.provider}/${input.region} ${input.image_id} → revision ${revision.revision_id}${input.activate !== false ? " (active)" : ""}`);
      return toInfo(revision);
    },

    async bakeFull(input: {
      provider: string;
      region: string;
      zone?: string;
      name: string;
      notes?: string;
      script?: string;
      waitSeconds?: number;
    }): Promise<NodeImageBuild> {
      if (deps.imagePolicy === "v06_qualified") {
        throw new EcfError("validation", "v0.6 requires the verified qualification pipeline; timer-based bake is disabled");
      }
      const provider = deps.getProvider(input.provider);
      if (!provider) throw new EcfError("not_found", `provider ${input.provider} 未注册`);
      // Base image: the active revision's image in this region (the only sane default).
      const activeRev = deps.registry.list().find(
        (r) => r.images.some((i) => i.provider === input.provider && i.region === input.region),
      );
      const baseImage = activeRev?.images.find((i) => i.provider === input.provider && i.region === input.region)?.image_id;
      if (!baseImage) throw new EcfError("validation", `${input.provider}/${input.region} 没有已登记的镜像——先在镜像页登记一个基础镜像`);
      if (deps.operations) {
        const waitSeconds = Math.max(60, Math.min(3600, Math.trunc(input.waitSeconds ?? 300)));
        const requestInput = {
          provider: input.provider,
          region: input.region,
          base_revision_id: activeRev.revision_id,
          image_name: input.name,
          build_kind: "instance_capture" as const,
          note: input.notes ?? "one-click bake",
          ...(input.zone == null ? {} : { zone: input.zone }),
          ...(input.script == null ? {} : { script: input.script }),
          wait_seconds: waitSeconds,
        };
        const requestKey = imageBuildRequestKey("bake-full", [
          input.provider, input.region, input.zone ?? null, input.name,
          input.notes ?? "", input.script ?? null, waitSeconds, activeRev.revision_id,
        ]);
        const { operation, build, dispatch } = claimJournalBuild(requestKey, requestInput);
        if (!dispatch) return build;
        const token = operation.operation_token;
        if (!token) throw new EcfError("internal", "journal operation is missing its capability token");
        void (async () => {
          let uncertain = false;
          try {
            const stage = (message: string): void => { build.error = message; };
            stage("开通临时实例…");
            const lease = ComputeLeaseSchema.parse({
              lease_id: `lease-bake-${operation.op_id}`,
              tenant: "image-bake",
              epoch: 1,
              provider: input.provider,
              resource_class: "elastic",
              isolation: "vm",
              enforcement: "both",
              billing: "spot",
              interruptible: true,
              expires_at: new Date(Date.now() + 90 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
              idempotency_key: `bake:${operation.op_id}`,
              state: "Acquiring",
              created_at: nowIso(),
              updated_at: nowIso(),
            });
            const spec = LaunchSpecSchema.parse({
              region: input.region,
              zone: input.zone ?? null,
              instance_type: "ecs.e-c1m2.large",
              billing: "spot",
              arch: "x86_64",
              isolation: "vm",
              node_image: { revision_id: activeRev.revision_id, provider_image_id: baseImage },
              system_disk_gib: 3,
              network: { public_ip: false, vpc_id: null, subnet_id: null, security_group_id: null, egress_class: "registries", egress_gateway: null },
              ttl_minutes: 60,
              labels: {},
              key_pair_name: null,
              ssh_key: null,
              user_data: [
                "#!/bin/sh",
                "# ECF one-click image bake: customization runs here.",
                "set -e",
                input.script ?? "echo no-customization > /root/.ecf-bake-done",
                "sync",
              ].join("\n"),
              purpose: "job",
            });
            uncertain = true;
            const result = await provider.acquire(lease, spec);
            uncertain = false;
            if (result.status !== "acquired" && result.status !== "already_exists") {
              throw new EcfError("provider_error", `acquire: ${result.status} ${result.message ?? ""}`);
            }
            const instanceId = result.resource_id ?? "";
            if (instanceId === "") {
              uncertain = true;
              throw new EcfError("provider_error", "provider acquire returned no resource id; outcome is unknown");
            }
            build.instance_id = instanceId;
            uncertain = true;
            deps.operations!.recordProviderResult(operation.op_id, token, { instance_id: instanceId });
            uncertain = false;

            stage(`实例 ${instanceId} 运行定制脚本（等待 ${Math.round(waitSeconds / 60)} 分钟）…`);
            await new Promise<void>((resolve) => setTimeout(resolve, waitSeconds * 1000));
            if (!isImageBakingProvider(provider)) {
              throw new EcfError("validation", "provider 不支持从实例构建镜像");
            }
            uncertain = true;
            const { imageId } = await provider.createImageFromInstance({
              region: input.region, instanceId, name: input.name,
            });
            uncertain = false;
            if (imageId.trim() === "") {
              uncertain = true;
              throw new EcfError("provider_error", "provider returned an empty image id; outcome is unknown");
            }
            build.image_id = imageId;
            uncertain = true;
            deps.operations!.recordProviderResult(operation.op_id, token, { image_id: imageId, instance_id: instanceId });
            uncertain = false;
            await pollJournaledImage(operation, build, provider, imageId, `bake:${instanceId}`, input.notes ?? "one-click bake");
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            if (uncertain) markJournalUnknown(operation, reason);
            else {
              try { failJournalBuild(operation, reason); }
              catch (failure) { log(`[node-image] journal failure transition failed for ${operation.op_id}: ${failure instanceof Error ? failure.message : String(failure)}`); }
            }
            build.state = uncertain ? "creating" : "failed";
            build.error = reason;
            log(`[node-image] journal bake ${build.id} ${uncertain ? "outcome unknown" : "failed"}: ${reason}`);
          }
        })();
        return { ...build };
      }
      const build: NodeImageBuild = {
        id: `bake-${Date.now().toString(36)}`,
        provider: input.provider,
        region: input.region,
        instance_id: "",
        name: input.name,
        image_id: null,
        state: "creating",
        error: null,
        started_at: new Date().toISOString(),
        revision_id: null,
      };
      builds.set(build.id, build);

      // Fire-and-forget pipeline; the UI watches build.state/error on the page.
      void (async () => {
        const stage = (msg: string): void => {
          build.error = msg; // reused as the progress column until terminal
        };
        try {
          stage("开通临时实例…");
          const leaseId = `lease-bake-${Date.now().toString(36)}`;
          const lease = ComputeLeaseSchema.parse({
            lease_id: leaseId,
            tenant: "image-bake",
            epoch: 1,
            provider: input.provider,
            resource_class: "elastic",
            isolation: "vm",
            enforcement: "both",
            billing: "spot",
            interruptible: true,
            expires_at: new Date(Date.now() + 90 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
            idempotency_key: `bake:${build.id}`,
            state: "Acquiring",
            created_at: nowIso(),
            updated_at: nowIso(),
          });
          const spec = LaunchSpecSchema.parse({
            region: input.region,
            zone: input.zone ?? null,
            instance_type: "ecs.e-c1m2.large",
            billing: "spot",
            arch: "x86_64",
            isolation: "vm",
            node_image: { revision_id: activeRev.revision_id, provider_image_id: baseImage },
            system_disk_gib: 3,
            network: { public_ip: false, vpc_id: null, subnet_id: null, security_group_id: null, egress_class: "registries", egress_gateway: null },
            ttl_minutes: 60,
            labels: {},
            key_pair_name: null,
            ssh_key: null,
            user_data: [
              "#!/bin/sh",
              "# ECF one-click image bake: customization runs here.",
              "set -e",
              input.script ?? "echo no-customization > /root/.ecf-bake-done",
              "sync",
            ].join("\n"),
            purpose: "job",
          });
          const result = await provider.acquire(lease, spec);
          if (result.status !== "acquired" && result.status !== "already_exists") {
            throw new EcfError("provider_error", `acquire: ${result.status} ${result.message ?? ""}`);
          }
          build.instance_id = result.resource_id ?? "";
          stage(`实例 ${build.instance_id} 运行定制脚本（等待 ${Math.round((input.waitSeconds ?? 300) / 60)} 分钟）…`);
          await new Promise((r) => setTimeout(r, Math.max(60, input.waitSeconds ?? 300) * 1000));

          stage("从实例制作镜像（云侧异步）…");
          if (!isImageBakingProvider(provider)) throw new EcfError("validation", "provider 不支持从实例构建镜像");
          const { imageId } = await provider.createImageFromInstance({ region: input.region, instanceId: build.instance_id, name: input.name });
          build.image_id = imageId;

          const deadline = Date.now() + POLL_BUDGET_MS;
          for (;;) {
            await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
            if (Date.now() > deadline) throw new EcfError("provider_error", `构建超时（>${POLL_BUDGET_MS / 60000} 分钟）`);
            const status = await provider.imageStatus({ region: input.region, imageId });
            if (status === "creating") continue;
            if (status === "failed") throw new EcfError("provider_error", `云侧构建失败（${imageId}）`);
            if (status === "available") {
              const revision = NodeImageRevisionSchema.parse({
                revision_id: input.name,
                created_at: new Date().toISOString(),
                build_source: `bake:${build.instance_id}`,
                images: [{ provider: input.provider, region: input.region, image_id: imageId }],
                notes: input.notes ?? "one-click bake",
              });
              deps.registry.register(revision, true);
              build.state = "available";
              build.revision_id = revision.revision_id;
              build.error = null;
              log(`[node-image] bake ${build.id}: ${imageId} available → revision ${revision.revision_id} activated`);
              break;
            }
          }
        } catch (err) {
          build.state = "failed";
          build.error = err instanceof Error ? err.message : String(err);
          log(`[node-image] bake ${build.id} failed: ${build.error}`);
        } finally {
          // The throwaway instance self-destructs via its TTL deadman
          // (AutoReleaseTime set at acquire) — no explicit release needed.
        }
      })();
      return { ...build };
    },

    async buildFromInstance(input: { provider: string; region: string; instance_id: string; name: string; notes?: string }): Promise<NodeImageBuild> {
      if (deps.imagePolicy === "v06_qualified") {
        throw new EcfError("validation", "v0.6 forbids AVAILABLE-only image publication; fresh-boot proof is required");
      }
      const provider = deps.getProvider(input.provider);
      if (!provider) throw new EcfError("not_found", `provider ${input.provider} 未注册`);
      if (!isImageBakingProvider(provider)) {
        throw new EcfError("validation", `provider ${input.provider} 不支持从实例构建镜像（需要 aliyun/tencent）`);
      }
      if (deps.operations) {
        const requestInput = {
          provider: input.provider,
          region: input.region,
          image_name: input.name,
          instance_id: input.instance_id,
          build_kind: "instance_capture" as const,
          note: input.notes ?? "",
        };
        const requestKey = imageBuildRequestKey("instance-capture", [
          input.provider, input.region, input.instance_id, input.name, input.notes ?? "",
        ]);
        const { operation, build, dispatch } = claimJournalBuild(requestKey, requestInput);
        if (!dispatch) return build;
        const token = operation.operation_token;
        if (!token) throw new EcfError("internal", "journal operation is missing its capability token");
        let uncertain = true;
        try {
          const { imageId } = await provider.createImageFromInstance({
            region: input.region,
            instanceId: input.instance_id,
            name: input.name,
          });
          if (imageId.trim() === "") {
            throw new EcfError("provider_error", "provider returned an empty image id; outcome is unknown");
          }
          build.image_id = imageId;
          deps.operations.recordProviderResult(operation.op_id, token, {
            image_id: imageId,
            instance_id: input.instance_id,
          });
          uncertain = false;
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          if (uncertain) markJournalUnknown(operation, reason);
          else {
            try { failJournalBuild(operation, reason); }
            catch (failure) { log(`[node-image] journal failure transition failed for ${operation.op_id}: ${failure instanceof Error ? failure.message : String(failure)}`); }
          }
          throw err;
        }
        void pollJournaledImage(
          operation, build, provider, build.image_id!, `instance:${input.instance_id}`, input.notes ?? "",
        );
        return { ...build };
      }
      const build: NodeImageBuild = {
        id: `b-${Date.now().toString(36)}`,
        provider: input.provider,
        region: input.region,
        instance_id: input.instance_id,
        name: input.name,
        image_id: null,
        state: "creating",
        error: null,
        started_at: new Date().toISOString(),
        revision_id: null,
      };
      builds.set(build.id, build);

      const { imageId } = await provider.createImageFromInstance({
        region: input.region,
        instanceId: input.instance_id,
        name: input.name,
      });
      build.image_id = imageId;
      log(`[node-image] CreateImage ok: ${input.provider}/${input.region} ${imageId} (from ${input.instance_id}) — polling`);

      // Fire-and-forget poller: the HTTP request returns immediately; the UI
      // watches build.state on the images page.
      void (async () => {
        const deadline = Date.now() + POLL_BUDGET_MS;
        for (;;) {
          await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
          if (Date.now() > deadline) {
            build.state = "failed";
            build.error = `构建超时（>${POLL_BUDGET_MS / 60000} 分钟），请在云控制台确认 ${imageId} 状态`;
            log(`[node-image] build ${build.id} timed out`);
            return;
          }
          const status = await provider.imageStatus({ region: input.region, imageId });
          if (status === "creating") continue;
          if (status === "failed") {
            build.state = "failed";
            build.error = `云侧构建失败（${imageId}）`;
            log(`[node-image] build ${build.id} failed`);
            return;
          }
          if (status === "available") {
            const revision = NodeImageRevisionSchema.parse({
              revision_id: input.name,
              created_at: new Date().toISOString(),
              build_source: `instance:${input.instance_id}`,
              images: [{ provider: input.provider, region: input.region, image_id: imageId }],
              notes: input.notes ?? "",
            });
            deps.registry.register(revision, true);
            build.state = "available";
            build.revision_id = revision.revision_id;
            log(`[node-image] ${imageId} available → revision ${revision.revision_id} registered & activated`);
            return;
          }
          // unknown: keep polling until the budget expires
        }
      })();
      return { ...build };
    },
  };
}
