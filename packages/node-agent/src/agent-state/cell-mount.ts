/**
 * Cell private capability layer (A04, #663) — the ONLY path a Cell agent
 * runtime may use to reach NFS, SSH and the DeepSeek proxy. Everything here
 * enforces the frozen A04 boundary: private endpoints only (no public
 * IP/NFS/SSH port can pass validation), non-root NFS mount identity fences
 * (reusing the A02 `NfsMountCapability` contract), per-capability READY
 * projections (never a single collapsed boolean), and the startup readiness
 * stage that must cover ZCode + NFS RW + SSH before the runtime reports
 * ready. Session-DB resume goes through the A02 snapshot engine's
 * last-CONSISTENT restore — the local DB is restored from the private NFS
 * snapshot, never from an unverified or public channel.
 */
import { isIP } from "node:net";
import { AgentStateContractError, assertNfsMountCapability } from "@ecf/contracts";
import type { Id, NfsMountCapability } from "@ecf/contracts";
import { AgentStateManifestStore } from "./manifest.ts";
import { restoreLastConsistentSnapshot } from "./snapshot.ts";
import type { AgentStateSnapshotFs, Sha256FileFn } from "./snapshot.ts";

/**
 * Local fail-closed boundary error for private-endpoint violations (the
 * shared contracts error-code enum intentionally stays A02-scoped; this guard
 * is a Cell-mount boundary, not an agent-state contract transition).
 */
export class CellBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CellBoundaryError";
  }
}

/** One private Cell endpoint (NFS/SSH/proxy listener). */
export interface CellEndpoint {
  kind: "nfs" | "ssh" | "proxy";
  host: string;
  port: number;
}

/** Fail-closed unless the endpoint is a strictly private cell address. */
export function assertPrivateCellEndpoint(endpoint: CellEndpoint): void {
  if (!Number.isInteger(endpoint.port) || endpoint.port <= 0 || endpoint.port > 65535) {
    throw new CellBoundaryError( `${endpoint.kind} endpoint port ${String(endpoint.port)} is not a valid port`);
  }
  const family = isIP(endpoint.host);
  const octets = endpoint.host.split(".").map(part => Number.parseInt(part, 10));
  const a = octets[0] ?? -1;
  const b = octets[1] ?? -1;
  const privateIpv4 = family === 4 && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
  const privateIpv6 = family === 6 && /^f[cd]/i.test(endpoint.host);
  const loopbackOnly = endpoint.host === "127.0.0.1" || endpoint.host === "localhost" || endpoint.host === "::1";
  if (!privateIpv4 && !privateIpv6 && !loopbackOnly) {
    throw new CellBoundaryError(
      `${endpoint.kind} endpoint ${endpoint.host}:${endpoint.port} is not a private cell address; public IP/NFS/SSH exposure is forbidden`,
    );
  }
}

/** Per-capability probe outcome (each capability projects independently). */
export interface CellCapabilityProbe {
  capability: "nfs" | "ssh" | "proxy" | "zcode";
  ready: boolean;
  detail: string;
  /** Present only for the NFS capability: the observed mount identity. */
  mount?: NfsMountCapability;
}

/** Injectable capability probe surface (fakes in tests; real probes in E3). */
export interface CellMountProbeDeps {
  /** POSIX stat-style mount identity probe (uid/gid/readonly/writable_by_uid). */
  statMount(nfsRoot: string): Promise<NfsMountCapability>;
  /** Write+read+unlink a probe file on the NFS root (RW proof). */
  probeReadWrite(nfsRoot: string): Promise<void>;
  /** Process uid for the non-root identity fence; null on hosts without one. */
  processUid(): number | null;
  /** Pinned-host-key SSH reachability probe (private endpoint only). */
  probeSsh(endpoint: CellEndpoint): Promise<{ ok: boolean; detail: string }>;
  /** Private proxy endpoint liveness probe (e.g. HEAD/CONNECT through it). */
  probeProxy(endpoint: CellEndpoint): Promise<{ ok: boolean; detail: string }>;
  /** ZCode runtime probe (e.g. `zcode --version` headless). */
  probeZcode(): Promise<{ ok: boolean; detail: string }>;
}

/**
 * NFS capability: the A02 fences (read-only, root-owned, uid-mismatch) PLUS a
 * real RW probe write. Any violation keeps the capability NOT READY with the
 * exact violations listed — it never silently degrades.
 */
export async function probeCellNfs(nfsRoot: string, deps: CellMountProbeDeps): Promise<CellCapabilityProbe> {
  try {
    const capability = await deps.statMount(nfsRoot);
    const uid = deps.processUid();
    try {
      assertNfsMountCapability(capability, { expectedUid: uid });
    } catch (err) {
      return { capability: "nfs", ready: false, detail: String((err as Error).message).slice(0, 300), mount: capability };
    }
    try {
      await deps.probeReadWrite(nfsRoot);
    } catch (err) {
      return { capability: "nfs", ready: false, detail: `NFS probe write failed: ${String((err as Error).message).slice(0, 200)}`, mount: capability };
    }
    return {
      capability: "nfs",
      ready: true,
      detail: `non-root uid=${capability.uid} rw mount verified by probe write`,
      mount: capability,
    };
  } catch (err) {
    return { capability: "nfs", ready: false, detail: `NFS stat probe failed: ${String((err as Error).message).slice(0, 200)}` };
  }
}

/** SSH capability on a strictly private endpoint with a pinned trust path. */
export async function probeCellSsh(endpoint: CellEndpoint, deps: CellMountProbeDeps): Promise<CellCapabilityProbe> {
  try {
    assertPrivateCellEndpoint(endpoint);
  } catch (err) {
    return { capability: "ssh", ready: false, detail: String((err as Error).message).slice(0, 300) };
  }
  const probed = await deps.probeSsh(endpoint);
  return { capability: "ssh", ready: probed.ok, detail: probed.detail };
}

/** DeepSeek proxy capability: private listener only, credential-free. */
export async function probeCellProxy(endpoint: CellEndpoint, deps: CellMountProbeDeps): Promise<CellCapabilityProbe> {
  try {
    assertPrivateCellEndpoint(endpoint);
  } catch (err) {
    return { capability: "proxy", ready: false, detail: String((err as Error).message).slice(0, 300) };
  }
  const probed = await deps.probeProxy(endpoint);
  return { capability: "proxy", ready: probed.ok, detail: probed.detail };
}

/** ZCode headless runtime capability. */
export async function probeCellZcode(deps: CellMountProbeDeps): Promise<CellCapabilityProbe> {
  const probed = await deps.probeZcode();
  return { capability: "zcode", ready: probed.ok, detail: probed.detail };
}

/**
 * Per-capability READY projection. Mandatory capabilities (zcode, nfs, ssh)
 * gate overall readiness; the proxy is mandatory only when configured — but
 * its failure is still projected, never hidden.
 */
export interface CellReadinessProjection {
  ready: boolean;
  capabilities: readonly CellCapabilityProbe[];
  notReady: readonly string[];
}

export function projectCellReadiness(
  capabilities: readonly CellCapabilityProbe[],
  options?: { proxyConfigured?: boolean },
): CellReadinessProjection {
  const mandatory = new Set(["zcode", "nfs", "ssh", ...(options?.proxyConfigured === false ? [] : ["proxy"])]);
  const notReady = capabilities.filter(c => mandatory.has(c.capability) && !c.ready).map(c => c.capability);
  return { ready: notReady.length === 0, capabilities, notReady };
}

/** Session-DB resume input: restore the local DB from the private NFS snapshot. */
export interface CellSessionRestoreInput {
  nfsRoot: string;
  manifestPath: string;
  /** Manifest writer identity (contracts Id string, e.g. `agent-…`). */
  writerId: Id;
  targetDbPath: string;
  fs?: AgentStateSnapshotFs;
  sha256File?: Sha256FileFn;
}

export interface CellSessionRestoreOutcome {
  restored: boolean;
  snapshotId: string | null;
  artifactSha256: string | null;
  detail: string;
}

/**
 * Restore the live local session DB from the last CONSISTENT private-NFS
 * snapshot (A02 semantics: COMPLETE-manifest-only, copy-then-rename,
 * copied-byte integrity verification). `expectSnapshot` expresses the two
 * honest outcomes: a resume boot EXPECTS one (absence is a typed failure),
 * while a first boot EXPECTS none (absence is simply "nothing to restore").
 */
export async function restoreCellSessionDatabase(
  input: CellSessionRestoreInput,
  expect: { snapshot: "expected" | "optional" },
): Promise<CellSessionRestoreOutcome> {
  const manifest = new AgentStateManifestStore({
    manifestPath: input.manifestPath,
    writerId: input.writerId,
  });
  try {
    await manifest.load();
  } catch (err) {
    if (expect.snapshot === "optional") {
      return { restored: false, snapshotId: null, artifactSha256: null, detail: `no manifest to resume from: ${String((err as Error).message).slice(0, 160)}` };
    }
    throw err;
  }
  try {
    const result = await restoreLastConsistentSnapshot({
      nfsRoot: input.nfsRoot,
      manifest,
      targetDbPath: input.targetDbPath,
      ...(input.fs !== undefined ? { fs: input.fs } : {}),
      ...(input.sha256File !== undefined ? { sha256File: input.sha256File } : {}),
    });
    return {
      restored: true,
      snapshotId: result.record.snapshot_id,
      artifactSha256: result.record.artifact_sha256,
      detail: `restored snapshot ${result.record.snapshot_id} (${result.record.artifact_bytes} B) to ${result.restoredTo}`,
    };
  } catch (err) {
    if (expect.snapshot === "optional" && err instanceof AgentStateContractError && err.code === "NO_CONSISTENT_SNAPSHOT") {
      return { restored: false, snapshotId: null, artifactSha256: null, detail: "no CONSISTENT snapshot on the private NFS root: fresh session" };
    }
    throw err;
  }
}

/** Full startup readiness stage result (A04 acceptance shape). */
export interface CellRuntimeReadiness {
  ready: boolean;
  capabilities: readonly CellCapabilityProbe[];
  notReady: readonly string[];
  sessionRestore: CellSessionRestoreOutcome;
}

export interface CellRuntimeReadinessOptions {
  nfs: { root: string; endpoint: CellEndpoint };
  ssh: CellEndpoint;
  proxy?: { endpoint: CellEndpoint };
  zcode: { expectVersionPrefix?: string };
  sessionRestore: CellSessionRestoreInput & { snapshot: "expected" | "optional" };
  deps: CellMountProbeDeps;
}

/**
 * The startup readiness stage covering ZCode + NFS RW + SSH (+ configured
 * proxy), with the session DB restored from the private NFS snapshot FIRST
 * (resume-before-ready: a runtime is never READY on top of an unrestored or
 * corrupted session). Private-endpoint validation runs before any probe.
 */
export async function runCellRuntimeReadinessStage(options: CellRuntimeReadinessOptions): Promise<CellRuntimeReadiness> {
  // Private boundary first: a public NFS/SSH/proxy endpoint fails the stage
  // before a single byte moves, regardless of probe outcomes.
  assertPrivateCellEndpoint(options.nfs.endpoint);
  assertPrivateCellEndpoint(options.ssh);
  if (options.proxy !== undefined) assertPrivateCellEndpoint(options.proxy.endpoint);

  const sessionRestore = await restoreCellSessionDatabase(
    { ...options.sessionRestore },
    { snapshot: options.sessionRestore.snapshot },
  );

  const capabilities: CellCapabilityProbe[] = [];
  let zcodeProbe = await probeCellZcode(options.deps);
  if (zcodeProbe.ready && options.zcode.expectVersionPrefix !== undefined &&
      !zcodeProbe.detail.includes(options.zcode.expectVersionPrefix)) {
    zcodeProbe = {
      ...zcodeProbe,
      ready: false,
      detail: `zcode version mismatch: expected prefix ${options.zcode.expectVersionPrefix}, observed "${zcodeProbe.detail}"`,
    };
  }
  capabilities.push(zcodeProbe);
  capabilities.push(await probeCellNfs(options.nfs.root, options.deps));
  capabilities.push(await probeCellSsh(options.ssh, options.deps));
  if (options.proxy !== undefined) {
    capabilities.push(await probeCellProxy(options.proxy.endpoint, options.deps));
  }
  const projection = projectCellReadiness(capabilities, { proxyConfigured: options.proxy !== undefined });
  return {
    ready: projection.ready,
    capabilities: projection.capabilities,
    notReady: projection.notReady,
    sessionRestore,
  };
}
