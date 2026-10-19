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
  return { ...registry, list: () => [...registry.list()] };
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
  return typeof (p as ImageBakingProvider | undefined)?.createImageFromInstance === "function";
}

export function createNodeImageAdmin(
  deps: { registry: NodeImageRegistryClient; getProvider: (name: string) => Provider | undefined; imagePolicy?: "legacy" | "v06_qualified" },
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

  return {
    revisions() {
      return deps.registry.list().map(toInfo);
    },

    activeRevisionId(): string | null {
      return deps.registry.activeRevisionId();
    },

    builds(): NodeImageBuild[] {
      return [...builds.values()].sort((a, b) => b.started_at.localeCompare(a.started_at));
    },

    async register(input: { provider: string; region: string; image_id: string; notes?: string; activate?: boolean }): Promise<ReturnType<NodeImageAdminHandle["revisions"]>[number]> {
      if (deps.imagePolicy === "v06_qualified" && input.activate !== false) {
        throw new EcfError("validation", "v0.6 forbids manual or unqualified global image activation");
      }
      if (!deps.getProvider(input.provider)) throw new EcfError("not_found", `provider ${input.provider} 未注册`);
      const revision = NodeImageRevisionSchema.parse({
        revision_id: `ni-${input.provider}-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${input.image_id.slice(-6).replace(/[^a-zA-Z0-9]/g, "")}`,
        created_at: new Date().toISOString(),
        build_source: "manual",
        images: [{ provider: input.provider, region: input.region, image_id: input.image_id }],
        notes: input.notes ?? "",
      });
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
