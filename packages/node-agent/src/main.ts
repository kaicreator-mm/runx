/**
 * Agent entrypoint — runnable directly: `node packages/node-agent/src/main.ts`
 * (Node ≥24 strips types natively; no build step).
 *
 * Environment (see config.ts AGENT_ENV_MAP for the full list):
 *   ECF_CONTROL_PLANE_URL   (required)  control-plane base URL
 *   ECF_AGENT_TOKEN         (required)  signed agent token (signAgentToken format)
 *   ECF_RUNTIME_BACKEND     process | docker | containerd (default process)
 *   ECF_WORK_DIR            scratch/jobs root (default <tmpdir>/ecf-agent)
 *   ECF_STORAGE_DIR         root for the built-in local "fs" storage adapter
 *                           (default <work_dir>/storage) — dev/MVP only;
 *                           production wires an OSS backend via @ecf/cli.
 *   ECF_STORAGE_ENDPOINT    optional storage endpoint host for internal
 *                           traffic classification (§10.3)
 *   ECF_NODE_IMAGE_REVISION optional node image revision id (§7.5)
 *   ECF_GATE_DNS_PROBE_NAME     optional DNS readiness probe name for the job
 *                               gate (INT001 composition of the N002
 *                               deployment-configured probe; absent = a gate
 *                               topology with resolvers refuses fail-closed)
 *   ECF_GATE_DNS_PROBE_EXPECT_A optional A record the probe must return
 *   ECF_GATED_OCI_HOLDER_IMAGE  optional trusted inert holder image
 *                               (digest-pinned ref) for the NET001 gated OCI
 *                               runtime capability; unset = capability absent
 *                               and every revision-backed Job is refused
 *                               typed before Running (fail-closed, K7)
 *   plus ECF_AGENT_ID / ECF_ROLE / ECF_EPOCH / ECF_LEASE_ID overrides and
 *   heartbeat/log/network tunables — all listed in AGENT_ENV_MAP.
 *
 * SIGTERM/SIGINT trigger a graceful stop (final "stopping" heartbeat).
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { EcfError, type StorageBackend, type StorageObjectMeta } from "@ecf/contracts";
import { GateRuntime, HostCommandExecutor } from "@ecf/network";
import { loadAgentConfig, dnsProbeFromConfig, type AgentConfig } from "./config.ts";
import { HttpControlPlaneClient } from "./client.ts";
import {
  ContainerdRuntime,
  DockerRuntime,
  ProcessRuntime,
  type ContainerRuntime,
} from "./runtime.ts";
import { NetworkAccountant } from "./accounting.ts";
import { JobRunner } from "./runner.ts";
import { LocalReaper } from "./reaper.ts";
import { AgentLoop } from "./agent.ts";
import { ProductionGateBoundary } from "./gate.ts";
import { HostNetworkProvisioner, ProvisionedGateBoundary } from "./host-provision.ts";
import { OciGatedRuntime } from "./oci-gated-runtime.ts";
import { EnvironmentHttpTransport, EnvironmentRunner } from "./environment-runner.ts";

// ---------------------------------------------------------------------------
// Dependency-free local storage adapter (dev/MVP). Implements StorageBackend
// over a directory tree so the agent package needs no storage dependency;
// @ecf/cli composes the real OSS backend in production.
// ---------------------------------------------------------------------------

export function createFsStorage(rootDir: string): StorageBackend {
  const root = path.resolve(rootDir);
  const resolveKey = (key: string): string => {
    const full = path.resolve(root, key);
    const rel = path.relative(root, full);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new EcfError("validation", `storage key escapes root dir: ${key}`);
    }
    return full;
  };
  return {
    scheme: "fs",
    async put(key, data, contentType) {
      const full = resolveKey(key);
      await mkdir(path.dirname(full), { recursive: true });
      let bytes: Uint8Array;
      if (data instanceof Uint8Array) {
        bytes = data;
      } else {
        const chunks: Uint8Array[] = [];
        for await (const chunk of data) chunks.push(chunk);
        bytes = Buffer.concat(chunks);
      }
      await writeFile(full, bytes);
      return {
        size_bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        content_type: contentType,
        last_modified: new Date().toISOString(),
      } satisfies StorageObjectMeta;
    },
    async getBytes(key) {
      try {
        return await readFile(resolveKey(key));
      } catch (err) {
        if (isNotFound(err)) return undefined;
        throw err;
      }
    },
    async head(key) {
      try {
        const s = await stat(resolveKey(key));
        if (!s.isFile()) return undefined;
        return { size_bytes: s.size, last_modified: s.mtime.toISOString() };
      } catch (err) {
        if (isNotFound(err)) return undefined;
        throw err;
      }
    },
    async delete(key) {
      await rm(resolveKey(key), { force: true });
    },
    async list(prefix) {
      const keys: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) await walk(p);
          else if (e.isFile()) keys.push(path.relative(root, p).split(path.sep).join("/"));
        }
      };
      await walk(root);
      return keys.filter((k) => k.startsWith(prefix)).sort();
    },
    /** Local fs cannot sign (§16.3) — dev only. */
    async getSignedUrl() {
      return undefined;
    },
  };
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "ENOENT";
}

export function createRuntimeFor(config: AgentConfig): ContainerRuntime {
  switch (config.runtime_backend) {
    case "docker":
      return new DockerRuntime();
    case "containerd":
      return new ContainerdRuntime();
    case "process":
      return new ProcessRuntime();
    default:
      throw new EcfError("validation", `unknown runtime backend: ${String(config.runtime_backend)}`);
  }
}

export async function main(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv.slice(2),
): Promise<AgentLoop> {
  const config = loadAgentConfig(env, argv);
  const storageDir = env.ECF_STORAGE_DIR ?? path.join(config.work_dir, "storage");
  const storage = createFsStorage(storageDir);
  const runtime = createRuntimeFor(config);
  const client = new HttpControlPlaneClient(config.control_plane_url, config.agent_token);
  const accountant = new NetworkAccountant({
    controlPlaneUrl: config.control_plane_url,
    storageEndpoint: env.ECF_STORAGE_ENDPOINT,
    internalCidrs: config.internal_cidrs,
  });
  await accountant.start();
  // N002 F1: the enforcement boundary is MANDATORY in the real config path —
  // every job must run inside an installed, exact-verified, admitted per-job
  // netns (fail-closed). On a host without ip/nft (e.g. a dev workstation)
  // prepare() fails at the executor and every job is refused — the honest
  // fail-closed direction; gated workers are Linux (R001-class).
  //
  // INT001 E3-2 convergence: the host MUST also be provisioned for
  // beyond-local delivery (net.ipv4.ip_forward=1 + MASQUERADE for the
  // 10.221.0.0/16 job prefix — the E3-registry-recorded bare-image gap).
  // Convergence happens HERE, before the loop ever registers, and is
  // re-converged before every gate prepare (ProvisionedGateBoundary); an
  // unprovisionable host is a fatal, clear error — the agent never accepts
  // gate-dependent work (fail-closed, INT-U2/INT-X1; no opt-out by design).
  const provisioner = new HostNetworkProvisioner(new HostCommandExecutor());
  const provisioned = await provisioner.ensureProvisioned();
  if (!provisioned.converged) {
    throw new EcfError(
      "validation",
      `host network provisioning failed (${provisioned.detail}) — refusing to run a gated worker on this host (fail-closed); ` +
        `converge the host state (sysctl net.ipv4.ip_forward=1, nft MASQUERADE for the 10.221.0.0/16 job prefix) and restart the agent`,
    );
  }
  const dnsProbe = dnsProbeFromConfig(config);
  const gate = new ProvisionedGateBoundary(
    new ProductionGateBoundary(
      new GateRuntime({
        executor: new HostCommandExecutor(),
        heartbeatPath: "/run/ecf/heartbeat",
        // INT001 composition: the deployment-configured DNS readiness probe
        // (ECF_GATE_DNS_PROBE_NAME / _EXPECT_A). N002 recorded the probe as
        // "deployment-configured, consumed downstream" — this is the
        // downstream consumption. Absent = no probe: a gate topology with
        // resolvers refuses readiness fail-closed (never a guessed probe).
        ...(dnsProbe ? { dnsProbe } : {}),
      }),
    ),
    provisioner,
  );
  const runner = new JobRunner(client, runtime, storage, accountant, config, {
    gate,
    // NET001 S3 (the composition point NET001 owns): the gated OCI runtime
    // capability. Configured (ECF_GATED_OCI_HOLDER_IMAGE set, digest-pinned
    // trusted inert image) ⇔ this agent can execute revision-backed Jobs
    // through the A1 lane; absent ⇒ ociGated null and every revision-backed
    // Job is refused typed before Running (fail-closed, K7). A FRESH
    // GateRuntime per execution (one instance per gate lifecycle), same
    // heartbeat path + DNS probe composition as the legacy boundary. NO
    // revisionLane resolver is wired at this base: no durable typed CP
    // channel for revision-backed Jobs exists before WIR001 (W2-R2 §B owns
    // capability-selected routing); inferring it from wire shape is
    // forbidden by the pack, so the A1 branch stays inert in production.
    ...(env.ECF_GATED_OCI_HOLDER_IMAGE
      ? {
          ociGated: new OciGatedRuntime({
            executor: new HostCommandExecutor(),
            holderImage: env.ECF_GATED_OCI_HOLDER_IMAGE,
            gateRuntimeFactory: () =>
              new GateRuntime({
                executor: new HostCommandExecutor(),
                heartbeatPath: "/run/ecf/heartbeat",
                ...(dnsProbe ? { dnsProbe } : {}),
              }),
            warn: (m) => console.warn(`[ecf-agent] ${m}`),
          }),
        }
      : {}),
  });
  const environmentRunner = env.ECF_GATED_OCI_HOLDER_IMAGE
    ? new EnvironmentRunner({
        agentId: config.agent_id,
        agentEpoch: config.epoch,
        transport: new EnvironmentHttpTransport({
          controlPlaneUrl: config.control_plane_url,
          agentToken: config.agent_token,
        }),
        oci: new OciGatedRuntime({
          executor: new HostCommandExecutor(),
          holderImage: env.ECF_GATED_OCI_HOLDER_IMAGE,
          gateRuntimeFactory: () =>
            new GateRuntime({
              executor: new HostCommandExecutor(),
              heartbeatPath: "/run/ecf/heartbeat",
              ...(dnsProbe ? { dnsProbe } : {}),
            }),
          warn: (m) => console.warn(`[ecf-agent][environment] ${m}`),
        }),
        storage,
        workspaceBase: path.join(config.work_dir, "environments"),
        pollIntervalMs: Math.max(250, Math.floor(config.heartbeat_interval_seconds * 1000)),
        warn: (m) => console.warn(`[ecf-agent][environment] ${m}`),
      })
    : null;
  environmentRunner?.start();
  const reaper = new LocalReaper({
    missedHeartbeatLimit: config.missed_heartbeat_limit,
    killJob: (reason) => runner.abortCurrent(`local reaper: ${reason}`),
    cleanup: async () => {
      await runtime.cleanup();
    },
  });
  const loop = new AgentLoop(client, runner, reaper, config);

  const onSignal = (signal: string): void => {
    console.warn(`[ecf-agent] ${signal} received — stopping gracefully`);
    environmentRunner?.stop();
    void loop.stop().then(() => process.exit(0));
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));

  await loop.start();
  return loop;
}

// Direct execution guard (`node src/main.ts`); imports stay side-effect free.
const invokedDirectly =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err: unknown) => {
    console.error("[ecf-agent] fatal:", err);
    process.exit(1);
  });
}
