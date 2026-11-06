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
 *   ECF_CHECKPOINT_STORAGE_DIR  optional dedicated root for the checkpoint
 *                           object backing (Composition-Completion G2,
 *                           #220): when set, the CHK002 put authority (the
 *                           @ecf/storage CheckpointObjectTransport owner
 *                           surface) composes over a dedicated fs backend and
 *                           the save-capture handler REGISTERS; absent ⇒ the
 *                           capability stays unregistered with the exact
 *                           `checkpoint_put_authority_unavailable` reason
 *                           (fail-closed — putting checkpoint objects through
 *                           an undesignated backend would orphan them).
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
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { connect as netConnect, isIP as netIsIP } from "node:net";
import { checkServerIdentity, connect as tlsConnect } from "node:tls";
import type { ConnectionOptions as TlsConnectionOptions } from "node:tls";
import { execFile } from "node:child_process";
import { EcfError, type StorageBackend, type StorageObjectMeta } from "@ecf/contracts";
import { RuntimeRevisionRecordSchema } from "@ecf/contracts";
import type { JobAssignment, RuntimeRevisionRecord, WorkspaceManifestLimits } from "@ecf/contracts";
import { DEFAULT_WORKSPACE_MANIFEST_LIMITS } from "@ecf/contracts";
import type { ArtifactBounds } from "@ecf/storage";
import { CheckpointObjectTransport } from "@ecf/storage";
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
import type { RevisionBackedJobLane } from "./oci-gated-runtime.ts";
import { LocalReaper } from "./reaper.ts";
import { AgentLoop } from "./agent.ts";
import { createSshHostKeyReader } from "./ssh-host-key.ts";
import { ProductionGateBoundary } from "./gate.ts";
import { HostNetworkProvisioner, ProvisionedGateBoundary } from "./host-provision.ts";
import { OciGatedRuntime } from "./oci-gated-runtime.ts";
import { EnvironmentHttpTransport, EnvironmentRunner } from "./environment-runner.ts";
import { ExecutionSupervisor, GateWatchdogService } from "./supervisor/index.ts";
import { NodeCheckpointCommandBridge } from "./checkpoint-bridge.ts";
import { createCheckpointCapture } from "./checkpoint-capture.ts";
import type { CheckpointPutAuthority } from "./checkpoint-capture.ts";
import { createCheckpointRestorer } from "./checkpoint-restore.ts";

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
      // T08 F-D05: streaming writes with incremental hashing — a large upload
      // is never buffered whole in memory.
      if (data instanceof Uint8Array) {
        await writeFile(full, data);
        return {
          size_bytes: data.byteLength,
          sha256: createHash("sha256").update(data).digest("hex"),
          content_type: contentType,
          last_modified: new Date().toISOString(),
        } satisfies StorageObjectMeta;
      }
      const hash = createHash("sha256");
      let size = 0;
      const handle = await open(full, "w");
      try {
        for await (const chunk of data) {
          hash.update(chunk);
          size += chunk.byteLength;
          await handle.write(chunk);
        }
      } finally {
        await handle.close();
      }
      return {
        size_bytes: size,
        sha256: hash.digest("hex"),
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

// ---------------------------------------------------------------------------
// WIR001 composition wiring (#128, AMENDMENT-A1 §B + EXECUTION_CONTRACT §2).
// Entry composition only — no runner/agent/handler logic is edited here.
// ---------------------------------------------------------------------------

/**
 * Stable fail-closed reasons for node-side capabilities that have no
 * owner-ready surface reachable from this package at this base (each is a
 * recorded owner/S5 follow-up, never improvised in wiring):
 *  - the CHK002 put authority's owner implementation is @ecf/storage's
 *    CheckpointObjectTransport; @ecf/node-agent has no dependency edge to it
 *    (adding one is an S5 manifest change outside WIR001's write set);
 *  - the CHK003 restorer requires an RT003 revision lookup, and no node-facing
 *    revision-read surface exists (the environment transport exposes only
 *    poll/result).
 */
export const CHECKPOINT_PUT_AUTHORITY_UNAVAILABLE = "checkpoint_put_authority_unavailable";
export const RUNTIME_REVISION_LOOKUP_UNAVAILABLE = "runtime_revision_lookup_unavailable";

/** Composition ports the node entry accepts (additive; optional by default). */
export type WorkerReadinessStage = "proxy_https_connect" | "controller_tcp" | "runtime_capability";

export interface WorkerReadinessPorts {
  /** Injectable deterministic probes; omitted ports use bounded Node/OS probes. */
  probeProxyHttpsConnect?: (proxyUrl: string, targetUrl: string, timeoutMs: number) => Promise<boolean>;
  probeControllerTcp?: (targetUrl: string, timeoutMs: number) => Promise<boolean>;
  probeRuntimeCapability?: (backend: AgentConfig["runtime_backend"], timeoutMs: number) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

export class WorkerReadinessError extends EcfError {
  readonly stage: WorkerReadinessStage;
  readonly attempts: number;
  readonly retryAfterMs: number;

  constructor(stage: WorkerReadinessStage, attempts: number, retryAfterMs: number) {
    super("validation", `worker readiness failed at ${stage} after ${attempts} bounded attempts`, {
      stage,
      attempts,
      retry_after_ms: retryAfterMs,
    });
    this.stage = stage;
    this.attempts = attempts;
    this.retryAfterMs = retryAfterMs;
  }
}

interface NetworkEndpoint {
  host: string;
  port: number;
}

function endpointFromUrl(value: string): NetworkEndpoint | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
    return { host, port };
  } catch {
    return null;
  }
}

function probeTcpEndpoint(targetUrl: string, timeoutMs: number): Promise<boolean> {
  const endpoint = endpointFromUrl(targetUrl);
  if (!endpoint) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = netConnect(endpoint);
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (deadline != null) clearTimeout(deadline);
      socket.destroy();
      resolve(ok);
    };
    deadline = setTimeout(() => finish(false), timeoutMs);
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * Prove the CONNECT tunnel can complete TLS to the configured HTTPS controller.
 * A proxy's 2xx CONNECT status alone is insufficient: broken proxies can
 * acknowledge CONNECT and immediately close the tunnel. Normal controller
 * requests still perform their own certificate validation; an optional CA is
 * exposed only to keep the local TLS integration test deterministic.
 */
export function probeProxyConnect(
  proxyUrl: string,
  targetUrl: string,
  timeoutMs: number,
  tlsOptions: Pick<TlsConnectionOptions, "ca"> = {},
): Promise<boolean> {
  let proxy: URL;
  let target: URL;
  try {
    proxy = new URL(proxyUrl);
    target = new URL(targetUrl);
  } catch {
    return Promise.resolve(false);
  }
  if ((proxy.protocol !== "http:" && proxy.protocol !== "https:") ||
      proxy.username !== "" || proxy.password !== "" || proxy.pathname !== "/" ||
      proxy.search !== "" || proxy.hash !== "" || target.protocol !== "https:") {
    return Promise.resolve(false);
  }
  const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
  const targetHost = target.hostname.replace(/^\[|\]$/g, "");
  const targetPort = target.port ? Number(target.port) : 443;
  const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === "https:" ? 443 : 80;
  if (!proxyHost || !targetHost || !Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65_535 ||
      !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65_535) {
    return Promise.resolve(false);
  }
  const authority = targetHost.includes(":") ? "[" + targetHost + "]:" + targetPort : targetHost + ":" + targetPort;
  return new Promise((resolve) => {
    const socket = proxy.protocol === "https:"
      ? tlsConnect({ host: proxyHost, port: proxyPort, ...(proxyHost.includes(":") ? {} : { servername: proxyHost }) })
      : netConnect({ host: proxyHost, port: proxyPort });
    let tunnel: ReturnType<typeof tlsConnect> | undefined;
    let settled = false;
    let response = "";
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (deadline != null) clearTimeout(deadline);
      tunnel?.destroy();
      socket.destroy();
      resolve(ok);
    };
    const onProxyData = (chunk: Buffer): void => {
      if (settled) return;
      response += chunk.toString("latin1");
      if (response.length > 8_192) return finish(false);
      const headerEnd = response.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const lineEnd = response.indexOf("\r\n");
      if (lineEnd < 0 || !/^HTTP\/1\.[01] 2\d\d(?:\s|$)/.test(response.slice(0, lineEnd))) {
        return finish(false);
      }
      socket.off("data", onProxyData);
      const tlsTargetOptions: TlsConnectionOptions = {
        socket,
        ...(netIsIP(targetHost) === 0 ? { servername: targetHost } : {}),
        ...tlsOptions,
        checkServerIdentity: (_hostname, certificate) => checkServerIdentity(targetHost, certificate),
      };
      try {
        tunnel = tlsConnect(tlsTargetOptions);
      } catch {
        return finish(false);
      }
      tunnel.once("secureConnect", () => finish(true));
      tunnel.once("error", () => finish(false));
      tunnel.once("close", () => finish(false));
    };
    deadline = setTimeout(() => finish(false), timeoutMs);
    socket.once("error", () => finish(false));
    socket.once(proxy.protocol === "https:" ? "secureConnect" : "connect", () => {
      socket.write("CONNECT " + authority + " HTTP/1.1\r\nHost: " + authority + "\r\nProxy-Connection: Keep-Alive\r\n\r\n");
    });
    socket.on("data", onProxyData);
  });
}
function probeRuntime(backend: AgentConfig["runtime_backend"], timeoutMs: number): Promise<boolean> {
  const command = backend === "process" ? process.execPath : backend === "docker" ? "docker" : "nerdctl";
  const args = backend === "process" ? ["--version"] : backend === "docker"
    ? ["version", "--format", "{{.Server.Version}}"]
    : ["info"];
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      resolve(!error && stdout.trim().length > 0);
    });
  });
}

/**
 * Cell admission gate. It runs before NetworkAccountant, environment polling,
 * watchdog startup and AgentLoop.start(), so a failed probe cannot emit the
 * first heartbeat or claim a job. Retries are bounded and exponentially
 * backed off; probe errors are intentionally collapsed to a typed stage so
 * proxy URLs and other configuration never leak into logs/errors.
 */
export async function runWorkerReadiness(
  config: AgentConfig,
  ports: WorkerReadinessPorts = {},
): Promise<void> {
  if (!config.worker_readiness_enabled) return;
  if (!config.cell_id || !config.cell_config_revision || !config.cell_proxy_https_url) {
    throw new WorkerReadinessError("proxy_https_connect", 0, 0);
  }
  const timeoutMs = config.worker_readiness_timeout_ms;
  const baseMs = config.worker_readiness_backoff_base_ms;
  const maxMs = config.worker_readiness_backoff_max_ms;
  const checks: Array<[WorkerReadinessStage, () => Promise<boolean>]> = [
    ["proxy_https_connect", () => (ports.probeProxyHttpsConnect ?? probeProxyConnect)(
      config.cell_proxy_https_url!, config.control_plane_url, timeoutMs,
    )],
    ["controller_tcp", () => (ports.probeControllerTcp ?? probeTcpEndpoint)(config.control_plane_url, timeoutMs)],
    ["runtime_capability", () => (ports.probeRuntimeCapability ?? probeRuntime)(config.runtime_backend, timeoutMs)],
  ];
  const sleep = ports.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let failedStage: WorkerReadinessStage = "proxy_https_connect";
  let retryAfterMs = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let ready = true;
    for (const [stage, check] of checks) {
      try {
        if (await check()) continue;
      } catch {
        // A typed stage is the only diagnostic surface; raw errors may contain
        // proxy endpoint/userdata and are never forwarded.
      }
      failedStage = stage;
      ready = false;
      break;
    }
    if (ready) return;
    retryAfterMs = Math.min(baseMs * 2 ** (attempt - 1), maxMs);
    if (attempt < 3) await sleep(retryAfterMs);
  }
  throw new WorkerReadinessError(failedStage, 3, retryAfterMs);
}

export interface AgentMainPorts {
  /** CHK002 node-side checkpoint put authority (owner surface, e.g. @ecf/storage CheckpointObjectTransport). */
  checkpointPut?: CheckpointPutAuthority;
  /** RT003 revision lookup for CHK003 restore validation. */
  resolveRuntimeRevision?: (revisionId: string) => RuntimeRevisionRecord | undefined | Promise<RuntimeRevisionRecord | undefined>;
  /** C03 worker-side admission probes; omitted uses bounded production probes. */
  workerReadiness?: WorkerReadinessPorts;
}

/**
 * WIR001 (AMENDMENT-A1 §B): the NET001 revision-backed Job discriminator.
 * An assignment is revision-backed IFF the control plane attached the RT003
 * projection (assignment.runtime != null; the WIR001 CP composition supplies
 * the registry lookup with legacy projection semantics). A null projection
 * keeps the legacy prebuilt-Job path byte-identical (WIR001-K6/F4). Executor
 * semantics stay NET001's: without the gated-OCI runtime the lane refuses the
 * Job typed BEFORE Running (NET001-K7, WIR001-N2b).
 */
export function revisionBackedJobLane(): RevisionBackedJobLane {
  return {
    resolve(assignment: JobAssignment) {
      // Qualified Dockerfile OCI publication takes precedence over the
      // libc-constrained legacy description. It is NOT an invitation to
      // fallback: inconsistent image/digest/legacy description is refused
      // before the runner can enter the gated ProcessRuntime path.
      const oci = assignment.oci_runtime;
      if (oci != null) {
        const expected = assignment.spec.runtime;
        const legacy = assignment.runtime;
        if (oci.kind !== "rt003_dockerfile_oci" ||
            expected.image !== oci.repository ||
            expected.digest !== oci.manifest_digest ||
            (legacy != null &&
              (legacy.image !== oci.repository ||
               legacy.digest !== oci.manifest_digest ||
               legacy.name !== oci.revision_id))) {
          throw new EcfError("validation", "qualified OCI assignment identity mismatch");
        }
        return {
          consumer: {
            consumer_kind: "job" as const,
            job_id: assignment.job_id, lease_id: assignment.lease_id,
            epoch: assignment.epoch,
          },
          revision: {
            revision_id: oci.revision_id,
            repository: oci.repository,
            manifest_digest: oci.manifest_digest,
          },
        };
      }
      const identity = assignment.runtime_revision;
      if (identity != null) {
        return {
          consumer: {
            consumer_kind: "job" as const,
            job_id: assignment.job_id,
            lease_id: assignment.lease_id,
            epoch: assignment.epoch,
          },
          revision: {
            revision_id: identity.revision_id,
            repository: identity.repository,
            manifest_digest: identity.manifest_digest,
          },
          platform: identity.platform,
        };
      }

      // Backward-compatible fallback for assignments produced before the
      // additive execution-identity projection existed. This still requires
      // the full RuntimeRevision (and therefore established libc); no missing
      // compatibility fact is fabricated.
      const runtime = assignment.runtime;
      if (runtime == null) return null;
      return {
        consumer: {
          consumer_kind: "job" as const,
          job_id: assignment.job_id,
          lease_id: assignment.lease_id,
          epoch: assignment.epoch,
        },
        revision: {
          revision_id: runtime.name,
          repository: runtime.image,
          manifest_digest: runtime.digest,
        },
      };
    },
  };
}

/**
 * WIR001: register the CHK002 capture and CHK003/RES002 restore-install
 * handlers on the environment runner with strictly the owners' ports.
 * Each registration happens exactly once per runner (the owner methods
 * themselves refuse a second registration, WIR001-DC-MN-NODE-1). A port the
 * composition cannot supply leaves that capability UNREGISTERED with an
 * explicit reason (fail-closed; the owner handler then refuses typed).
 * Returns the list of disabled reasons (empty when fully wired).
 */
export function wireEnvironmentRunnerHandlers(
  runner: EnvironmentRunner,
  opts: {
    storage: StorageBackend;
    stagingParent: string;
    checkpointPut?: CheckpointPutAuthority;
    resolveRuntimeRevision?: AgentMainPorts["resolveRuntimeRevision"];
    limits?: { policy: WorkspaceManifestLimits; worker: WorkspaceManifestLimits };
    warn?: (message: string) => void;
  },
): string[] {
  const disabled: string[] = [];
  const warn = opts.warn ?? (() => undefined);
  if (opts.checkpointPut != null) {
    runner.registerCheckpointSaveCaptureHandler({ capture: createCheckpointCapture({}), put: opts.checkpointPut });
  } else {
    disabled.push(CHECKPOINT_PUT_AUTHORITY_UNAVAILABLE);
    warn(`checkpoint save capture handler not registered (${CHECKPOINT_PUT_AUTHORITY_UNAVAILABLE})`);
  }
  if (opts.resolveRuntimeRevision != null) {
    // The SEC1-narrowed restorer port admits ONLY the read surface
    // {getBytes, head} — pass a narrowed view, never the full backend.
    const readPort = {
      getBytes: (key: string) => opts.storage.getBytes(key),
      head: (key: string) => opts.storage.head(key),
    };
    runner.registerCheckpointRestoreInstallHandler({
      restorer: createCheckpointRestorer({
        storage: readPort,
        resolveRuntimeRevision: opts.resolveRuntimeRevision,
        limits: opts.limits ?? { policy: DEFAULT_WORKSPACE_MANIFEST_LIMITS, worker: DEFAULT_WORKSPACE_MANIFEST_LIMITS },
        stagingParent: opts.stagingParent,
      }),
    });
  } else {
    disabled.push(RUNTIME_REVISION_LOOKUP_UNAVAILABLE);
    warn(`checkpoint restore install handler not registered (${RUNTIME_REVISION_LOOKUP_UNAVAILABLE})`);
  }
  return disabled;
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

// ---------------------------------------------------------------------------
// Composition-Completion G2/G4 (#220) — the production `main()` ports wiring.
// Entry composition only, strictly the owners' constructors: the CHK002 put
// authority is @ecf/storage's CheckpointObjectTransport over the deployment-
// designated checkpoint storage root; the CHK003 revision lookup rides the
// CP's agent-authenticated ENV003 revision read. Absent config keeps the
// EXACT same disabled-with-reason surfaces in wireEnvironmentRunnerHandlers.
// ---------------------------------------------------------------------------

/** The deployment-designated checkpoint storage root (G2); null = unconfigured. */
export function checkpointStorageDirFromEnv(env: Record<string, string | undefined>): string | null {
  const value = env.ECF_CHECKPOINT_STORAGE_DIR;
  return value != null && value !== "" ? value : null;
}

/**
 * G4 (#220): the node-facing RT003 revision lookup over the CP's
 * agent-authenticated read route (the ENV003 command-channel machinery: the
 * same agent token, the same transport). A typed 404 maps to `undefined`
 * (absent revision); every other failure is a typed error — the CHK003
 * restorer's own authority decides visibility/READY/platform compatibility.
 */
export function createAgentRuntimeRevisionLookup(options: {
  controlPlaneUrl: string;
  agentToken: string;
  fetchFn?: typeof fetch;
}): NonNullable<AgentMainPorts["resolveRuntimeRevision"]> {
  const base = options.controlPlaneUrl.replace(/\/$/, "");
  const fetchFn = options.fetchFn ?? fetch;
  return async (revisionId: string): Promise<RuntimeRevisionRecord | undefined> => {
    const response = await fetchFn(`${base}/v1/agent/runtime-revisions/${encodeURIComponent(revisionId)}`, {
      headers: { authorization: `Bearer ${options.agentToken}` },
    });
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new EcfError("internal", `runtime revision lookup returned HTTP ${response.status}`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new EcfError("internal", `runtime revision lookup returned non-JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    const revision = (body as { revision?: unknown } | null)?.revision;
    return RuntimeRevisionRecordSchema.parse(revision);
  };
}

/**
 * The production self-wired `AgentMainPorts` (G2/G4): the checkpoint put
 * authority composes only when the deployment designates the checkpoint
 * storage root; the revision lookup composes from the agent's existing CP
 * coordinates. Caller-supplied ports always win (the composition override).
 */
export function composeAgentMainPorts(
  env: Record<string, string | undefined>,
  options: {
    controlPlaneUrl: string;
    agentToken: string;
    fetchFn?: typeof fetch;
  },
): AgentMainPorts {
  const ports: AgentMainPorts = {};
  const checkpointStorageDir = checkpointStorageDirFromEnv(env);
  if (checkpointStorageDir != null) {
    ports.checkpointPut = new CheckpointObjectTransport({ backend: createFsStorage(checkpointStorageDir) });
  }
  ports.resolveRuntimeRevision = createAgentRuntimeRevisionLookup({
    controlPlaneUrl: options.controlPlaneUrl,
    agentToken: options.agentToken,
    ...(options.fetchFn != null ? { fetchFn: options.fetchFn } : {}),
  });
  return ports;
}

/**
 * T08 artifact bounds (F-D05): the production defaults with env overrides.
 * Explicit limits — an oversize artifact is a typed failure, never a silent
 * truncation or an unbounded upload.
 */
export const DEFAULT_ARTIFACT_BOUNDS: ArtifactBounds = {
  maxObjects: 1000,
  maxObjectBytes: 1024 * 1024 * 1024,
  maxTotalBytes: 5 * 1024 * 1024 * 1024,
};

export function artifactBoundsFromEnv(env: Record<string, string | undefined>): ArtifactBounds {
  const int = (raw: string | undefined): number | undefined => {
    if (raw == null || raw === "") return undefined;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  return {
    ...(int(env.ECF_ARTIFACT_MAX_OBJECTS) !== undefined ? { maxObjects: int(env.ECF_ARTIFACT_MAX_OBJECTS) } : {}),
    ...(int(env.ECF_ARTIFACT_MAX_OBJECT_BYTES) !== undefined
      ? { maxObjectBytes: int(env.ECF_ARTIFACT_MAX_OBJECT_BYTES) }
      : {}),
    ...(int(env.ECF_ARTIFACT_MAX_TOTAL_BYTES) !== undefined
      ? { maxTotalBytes: int(env.ECF_ARTIFACT_MAX_TOTAL_BYTES) }
      : {}),
  };
}

/**
 * T08 (F-D03) supervision composition: the independent gate watchdog service
 * (its own OS process — spawned by start(), never in-process) plus the ONE
 * ExecutionSupervisor both lanes share. The watchdog's heartbeat path is the
 * GateRuntime's heartbeatPath seam (/run/ecf/heartbeat): the gate monitor's
 * refreshes persist the node monotonic clock there and the independent child
 * cuts when it goes stale. Pure composition — start()/stop() are the caller's
 * lifecycle steps.
 */
export function buildExecutionSupervision(
  env: Record<string, string | undefined>,
  config: AgentConfig,
  opts: { warn?: (message: string) => void } = {},
): { watchdog: GateWatchdogService; supervisor: ExecutionSupervisor } {
  const warn = opts.warn ?? ((m: string) => console.warn(`[ecf-agent] ${m}`));
  const staleRaw = env.ECF_GATE_WATCHDOG_STALE_THRESHOLD_MS;
  const staleParsed = staleRaw == null || staleRaw === "" ? Number.NaN : Number.parseInt(staleRaw, 10);
  const watchdog = new GateWatchdogService({
    runDir: path.join(config.work_dir, "watchdog"),
    heartbeatPath: "/run/ecf/heartbeat",
    staleThresholdMs: Number.isFinite(staleParsed) && staleParsed > 0 ? staleParsed : 10_000,
    pollMs: 250,
    warn,
  });
  const supervisor = new ExecutionSupervisor({ watchdog, warn });
  return { watchdog, supervisor };
}

/**
 * M2: bounded wait for the Environment lane's verified teardown on graceful
 * shutdown (env-tunable; default 30s).
 */
export function environmentDrainTimeoutFromEnv(env: Record<string, string | undefined>): number {
  const raw = env.ECF_ENVIRONMENT_DRAIN_TIMEOUT_MS;
  const parsed = raw == null || raw === "" ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30_000;
}

export interface GracefulShutdownPorts {
  /** Job loop stop (runner.abortAndDrain + scratch/holder effects). */
  loopStop(): Promise<void>;
  /** Environment drain: abort in-flight work and await its true-idle teardown. */
  drainEnvironment(): Promise<void>;
  stopWatchdog(): Promise<void>;
  exit(code: number): void;
  log(message: string): void;
  error(message: string): void;
  drainTimeoutMs: number;
}

function shutdownSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * M2 graceful-shutdown ordering (mirrors the reaper-cleanup ordering: job
 * drain first, then the environment drain, and only then the watchdog):
 *
 *   loop.stop() → environment drain (BOUNDED) → watchdog.stop() → exit(0)
 *
 * The environment drain aborts the in-flight workload and awaits its verified
 * true-idle teardown — it MUST complete before the watchdog is stopped or the
 * process exits, or a holder/gate teardown could be abandoned mid-flight. If
 * the drain exceeds the bound (or the job stop is unverified), the sequence
 * LOGS and returns WITHOUT stopping the watchdog and WITHOUT exiting: no
 * clean shutdown is claimed and the independent watchdog stays available for
 * operator diagnosis.
 */
export async function gracefulShutdownSequence(ports: GracefulShutdownPorts, signal: string): Promise<void> {
  try {
    await ports.loopStop();
  } catch (err) {
    ports.error(`[ecf-agent] shutdown cleanup unverified: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  let drained: boolean;
  try {
    drained = await Promise.race([
      ports.drainEnvironment().then(() => true),
      shutdownSleep(ports.drainTimeoutMs).then(() => false),
    ]);
  } catch (err) {
    ports.error(`[ecf-agent] environment drain failed: ${err instanceof Error ? err.message : String(err)}`);
    drained = false;
  }
  if (!drained) {
    ports.error(
      `[ecf-agent] ${signal}: environment drain did not settle within ${ports.drainTimeoutMs}ms — ` +
        "not claiming a clean shutdown; the independent gate watchdog stays up for diagnosis",
    );
    return;
  }
  await ports.stopWatchdog();
  ports.exit(0);
}

export async function main(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv.slice(2),
  ports: AgentMainPorts = {},
): Promise<AgentLoop> {
  const config = loadAgentConfig(env, argv);
  // C03: readiness is a hard admission gate. It must precede every heartbeat,
  // assignment poll, environment poll and any worker claim.
  await runWorkerReadiness(config, ports.workerReadiness);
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
  // T08 (F-D03): the independent gate watchdog is COMPOSED in production —
  // its child is a separate OS process owned (started/health-checked/stopped)
  // by the supervisor; agent death cannot silence it. A watchdog that cannot
  // start is a fatal, clear error: this agent never accepts gated work
  // without its independent cut authority.
  const { watchdog, supervisor } = buildExecutionSupervision(env, config);
  await watchdog.start();
  const runner = new JobRunner(client, runtime, storage, accountant, config, {
    gate,
    supervisor,
    // T08 F-D05: explicit artifact bounds on every production collection.
    artifactBounds: { ...DEFAULT_ARTIFACT_BOUNDS, ...artifactBoundsFromEnv(env) },
    // NET001 S3 (the composition point NET001 owns): the gated OCI runtime
    // capability. Configured (ECF_GATED_OCI_HOLDER_IMAGE set, digest-pinned
    // trusted inert image) ⇔ this agent can execute revision-backed Jobs
    // through the A1 lane; absent ⇒ ociGated null and every revision-backed
    // Job is refused typed before Running (fail-closed, K7). A FRESH
    // GateRuntime per execution (one instance per gate lifecycle), same
    // heartbeat path + DNS probe composition as the legacy boundary.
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
    // WIR001 (AMENDMENT-A1 §B, resolving the deliberate deferral that was
    // documented here at the base): the NET001 revision-backed Job
    // discriminator port — W2-R2 §B owns capability-selected routing, and the
    // WIR001 CP composition now supplies the durable typed RT003 projection
    // this resolver consumes. The resolver marks an assignment
    // revision-backed IFF the CP attached the projection; assignments without
    // one keep the legacy prebuilt path byte-identical (WIR001-K6/F4).
    revisionLane: revisionBackedJobLane(),
  });
  // Composition-Completion G5 (#220): the environment transport is hoisted so
  // the checkpoint dispatch bridge shares the SAME agent-token authenticated
  // command channel as the environment poll/result loop.
  const holderImage = env.ECF_GATED_OCI_HOLDER_IMAGE;
  const environmentTransport = holderImage != null
    ? new EnvironmentHttpTransport({
        controlPlaneUrl: config.control_plane_url,
        agentToken: config.agent_token,
      })
    : null;
  const environmentRunner = environmentTransport != null && holderImage != null
    ? new EnvironmentRunner({
        agentId: config.agent_id,
        agentEpoch: config.epoch,
        transport: environmentTransport,
        oci: new OciGatedRuntime({
          executor: new HostCommandExecutor(),
          holderImage,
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
        // T08: the SAME supervised lifecycle (budget/counter/heartbeat
        // monitoring + watchdog handoff) as the Job lane.
        supervisor,
        warn: (m) => console.warn(`[ecf-agent][environment] ${m}`),
      })
    : null;
  // Composition-Completion G5 (#220): the node side of the CP↔node checkpoint
  // dispatch bridge — bounded polling over the same transport; stopped with
  // the runner on graceful shutdown.
  const checkpointBridge =
    environmentRunner != null && environmentTransport != null
      ? new NodeCheckpointCommandBridge({
          runner: environmentRunner,
          transport: environmentTransport,
          pollIntervalMs: Math.max(250, Math.floor(config.heartbeat_interval_seconds * 1000)),
          warn: (m) => console.warn(`[ecf-agent][environment] ${m}`),
        })
      : null;
  if (environmentRunner != null) {
    // WIR001: CHK002 capture + CHK003/RES002 restore-install handler
    // registration with strictly the owners' ports. A port the composition
    // cannot supply at this base leaves that capability unregistered with an
    // explicit reason (fail-closed; the owner handler then refuses typed) —
    // recorded owner/S5 follow-ups, never improvised in wiring.
    //
    // Composition-Completion G2/G4 (#220): main() now SELF-WIRES the
    // production ports — the CHK002 put authority when
    // ECF_CHECKPOINT_STORAGE_DIR designates the checkpoint storage root
    // (absent ⇒ the exact `checkpoint_put_authority_unavailable` surface is
    // preserved) and the CHK003 revision lookup over the CP's agent-facing
    // read. Caller-supplied ports always win. The restore read port uses the
    // SAME designated checkpoint backend (capture and restore must agree on
    // the deployment's checkpoint object storage).
    const selfPorts = composeAgentMainPorts(env, {
      controlPlaneUrl: config.control_plane_url,
      agentToken: config.agent_token,
    });
    const effectivePorts: AgentMainPorts = { ...selfPorts, ...ports };
    const checkpointStorageRoot = checkpointStorageDirFromEnv(env);
    const checkpointStorage =
      checkpointStorageRoot != null ? createFsStorage(checkpointStorageRoot) : storage;
    for (const reason of wireEnvironmentRunnerHandlers(environmentRunner, {
      storage: checkpointStorage,
      // Lifecycle-Convergence #6 (#230): the CHK003 restorer's stagingParent
      // MUST be the owner Workspace Root's PARENT — the runner's workspaceBase
      // (targetRoot = workspaceBase/owner-<identity> is its direct child; the
      // RES002 IMPLEMENTATION_MAP restore-handler contract :893-895). The prior
      // checkpoint-restore-staging path broke every RESUME install with
      // "targetRoot must be a direct child of the configured stagingParent".
      stagingParent: path.join(config.work_dir, "environments"),
      ...(effectivePorts.checkpointPut != null ? { checkpointPut: effectivePorts.checkpointPut } : {}),
      ...(effectivePorts.resolveRuntimeRevision != null ? { resolveRuntimeRevision: effectivePorts.resolveRuntimeRevision } : {}),
      warn: (m) => console.warn(`[ecf-agent][environment] ${m}`),
    })) {
      console.warn(`[ecf-agent][environment] capability disabled (${reason}) — legacy Job path unaffected`);
    }
  }
  environmentRunner?.start();
  checkpointBridge?.start();
  const reaper = new LocalReaper({
    missedHeartbeatLimit: config.missed_heartbeat_limit,
    killJob: (reason) => runner.abortCurrent(`local reaper: ${reason}`),
    cleanup: async () => {
      // Reaper's killJob is only a synchronous abort request. On NET001 the
      // Docker signal, gate teardown and holder removal complete later; no
      // stale-epoch/deadman exit can precede those owned async effects.
      await runner.abortAndDrain("local reaper cleanup");
      // T08 F-D04/F-D06: restart cleanup touches only the EXACT owned
      // leftovers of the execution that was running at trip time — with no
      // known identity it touches nothing.
      await runtime.cleanup({ jobId: runner.currentJobId });
      await environmentRunner?.abortAndDrain("local reaper cleanup");
    },
  });
  // Explicit capability negotiation: a legacy Agent without the trusted
  // gated OCI holder is never offered a libc-less RT003 ticket by CP.
  // M05 Worker SSH: production composition installs the runtime host PUBLIC
  // key reader (ECF_SSH_HOST_KEY_PUBLIC_PATH override; default sshd path).
  // Only the .pub file is read — never private host key bytes.
  const loop = new AgentLoop(client, runner, reaper, config, {
    ...(env.ECF_GATED_OCI_HOLDER_IMAGE
      ? { ociRuntimeProtocol: "rt003_dockerfile_oci_v1" as const }
      : {}),
    sshHostKey: createSshHostKeyReader(
      env.ECF_SSH_HOST_KEY_PUBLIC_PATH ? { path: env.ECF_SSH_HOST_KEY_PUBLIC_PATH } : {},
    ),
  });

  const onSignal = (signal: string): void => {
    console.warn(`[ecf-agent] ${signal} received — stopping gracefully`);
    checkpointBridge?.stop();
    environmentRunner?.stop();
    // M2: the shutdown SEQUENCE awaits the environment drain (in-flight abort
    // + verified true-idle teardown) under a bound BEFORE the watchdog is
    // stopped or the process exits — a timeout logs and leaves the watchdog
    // running instead of claiming a clean shutdown.
    void gracefulShutdownSequence({
      loopStop: () => loop.stop(),
      drainEnvironment: async () => {
        await environmentRunner?.abortAndDrain(`${signal} graceful stop`);
      },
      stopWatchdog: () => watchdog.stop(),
      exit: (code) => process.exit(code),
      log: (m) => console.warn(m),
      error: (m) => console.error(m),
      drainTimeoutMs: environmentDrainTimeoutFromEnv(env),
    }, signal);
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
