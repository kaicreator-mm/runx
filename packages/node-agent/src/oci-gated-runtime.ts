/**
 * NET001 Gated OCI Runtime Adapter (W1-R2 §NET001; Execution Pack
 * v0.4-NET001-2e2720ca-E1; L3: docs/implementation/v0.4/l3/NET001_gated-oci-runtime-adapter.md).
 *
 * ONE bounded, consumer-neutral gated OCI execution mechanism:
 *
 *   RT001 projection (repository@manifest_digest)
 *     -> materialize()      exact digest pull + POSITIVE RepoDigests verification
 *     -> createHolder()     trusted inert holder container, --network none, exact owner labels
 *     -> GateRuntime.prepareNamespaceTarget()  complete N001 gate installed INTO the holder netns
 *     -> verifyHolderOwnership()  owner match on daemon-read labels          ┐
 *     -> gate admission: fresh exact readback + inode equality               ├ NET001-K1, before
 *     -> launch()           workload container, --network container:<holder> ┘ any workload process
 *     -> collect            streamed stdout/stderr + exact exit
 *     -> teardown()         workload rm -f -> verified gate teardown -> holder rm -f, all verified
 *
 * There is NO bridge/host/none-without-gate/ProcessRuntime path for the lane
 * (K2/K7): the argv builder has no parameter that can express them (N1), and
 * the runner branch refuses typed before RUNNING when the capability or the
 * holder is absent (K7).
 *
 * Execution seams: one-shot host commands (docker inspect/pull/rm/kill,
 * readlink) go through the injected GateExecutor (same seam as GateRuntime);
 * the long-running attached `docker run` goes through the injectable SpawnFn
 * for streamed output. No other I/O exists in this module.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import {
  compileEgressPolicy,
  EcfError,
  EnvironmentCapabilityDescriptorSchema,
  type EnvironmentCapabilityDescriptor,
  type JobAssignment,
  type NetworkSpec,
} from "@ecf/contracts";
import {
  installPrecondition,
  observeNamespaceInode,
  validateNetworkSpec,
  verifyNamespaceTargetCurrent,
  NetworkNamespaceTargetSchema,
  type AdmittedGate,
  type GateExecutor,
  type GateIntent,
  type GateRefusal,
  type GatedWorkloadOwner,
  type JobGateIdentity,
  type NetworkNamespaceTarget,
  type TeardownResult,
} from "@ecf/network";
import type { RunResult, SpawnFn } from "./runtime.ts";

// ---------------------------------------------------------------------------
// A1 lane port types (the WIR001-facing discriminator)
// ---------------------------------------------------------------------------

/**
 * Typed revision-backed Job fact: ENV001 AllocationConsumer job-variant
 * identity + RT001 projection identity (repository + ManifestDigest).
 * `manifest_digest` is the RT001 branded ManifestDigest transported as a
 * string; `revision_id`/`job_id` are the branded Id transports. Never
 * inferred from image-string shape — the resolver port below is the only
 * source (WIR001 W2-R2 §B owns the production resolver).
 */
export interface RevisionBackedJobResolution {
  consumer: {
    consumer_kind: "job";
    job_id: string;
    lease_id: string;
    epoch: number;
  };
  revision: {
    revision_id: string;
    repository: string;
    manifest_digest: string;
  };
  /** OCI platform (e.g. "linux/amd64") when the revision declares one. */
  platform?: string;
}

/** The discriminator port: null ⇒ legacy path (byte-identical). */
export interface RevisionBackedJobLane {
  resolve(assignment: JobAssignment): RevisionBackedJobResolution | null;
}

export type GatedOciSupportVerdict = { supported: true } | { supported: false; reason: string };

// ---------------------------------------------------------------------------
// Holder-target gate port (structural; GateRuntime satisfies it)
// ---------------------------------------------------------------------------

export interface HolderTargetGateRuntime {
  prepareNamespaceTarget(input: {
    identity: JobGateIdentity;
    spec: NetworkSpec;
    intent: GateIntent | null;
    target: NetworkNamespaceTarget;
  }): Promise<AdmittedGate | GateRefusal>;
}

// ---------------------------------------------------------------------------
// Options / request / result types
// ---------------------------------------------------------------------------

export interface OciGatedRuntimeOptions {
  /** One-shot host command seam (docker inspect/pull/rm/kill, readlink). */
  executor: GateExecutor;
  /** Streaming spawn seam for the attached workload run (default: node spawn). */
  spawnFn?: SpawnFn;
  /**
   * Node-configured trusted inert holder image (digest-pinned ref). Absence in
   * composition means the capability is absent — the runner refuses every
   * revision-backed Job typed before RUNNING (fail-closed, K7).
   */
  holderImage: string;
  /** Inert holder command (default ["sleep","1000000"]). */
  holderCommand?: string[];
  /** A FRESH gate runtime per execution (one instance per lifecycle). */
  gateRuntimeFactory: () => HolderTargetGateRuntime;
  warn?: (message: string) => void;
  /** docker kill TERM → KILL grace (default 5000ms). */
  killGraceMs?: number;
  /** Verified-delete attempts for exact-id teardown (default 3). */
  deleteAttempts?: number;
  /** Label namespace prefix (default "ecf.net001"). */
  labelPrefix?: string;
  /** Docker CLI binary (default "docker"). */
  cli?: string;
}

export interface OciGatedPrepareRequest {
  /** Gate identity (job-shaped; the A1 lane maps the assignment fence). */
  identity: JobGateIdentity;
  /** Consumer-neutral typed workload owner (labels + admission match). */
  owner: GatedWorkloadOwner;
  spec: NetworkSpec;
  intent: GateIntent | null;
  resolution: RevisionBackedJobResolution;
  /** Owner-local workspace root — the ONLY host path ever mounted. */
  workspace: string;
  hardCostCapability?: { registered: boolean; capabilityId: string | null };
}

export interface OciGatedPrepared {
  owner: GatedWorkloadOwner;
  target: NetworkNamespaceTarget;
  holderName: string;
  workloadName: string;
  /** Owner-local workspace root — the ONLY host path ever mounted. */
  workspaceRoot: string;
  /** Verbatim `repository@manifest_digest` — never a tag (K6). */
  imageRef: string;
  /** Local image config id recorded at materialize (the P3 binding chain). */
  imageId: string;
  cacheHit: boolean;
  gate: AdmittedGate;
}

export interface OciGatedTeardownResult {
  workloadAbsent: boolean;
  gate: TeardownResult;
  holderAbsent: boolean;
  /** workloadAbsent ∧ gate.verified ∧ holderAbsent — never asserted otherwise. */
  verified: boolean;
}

/**
 * The structural lane port the JobRunner consumes (test doubles implement
 * this; the production adapter is OciGatedRuntime below).
 */
export interface OciGatedLaneRuntime {
  supports(resolution: RevisionBackedJobResolution): GatedOciSupportVerdict;
  prepare(req: OciGatedPrepareRequest): Promise<OciGatedPrepared>;
  launch(prepared: OciGatedPrepared, policy: OciGatedLaunchPolicy): Promise<RunResult>;
  teardown(prepared: OciGatedPrepared, reason: string): Promise<OciGatedTeardownResult>;
}

export interface OciGatedLaunchPolicy {
  command: readonly string[];
  /** Pre-scrubbed env only (runner's sanitizeJobEnv output). */
  env: Record<string, string>;
  /** Safe relative workdir under /workspace (default "/workspace"). */
  workdir?: string | null;
  timeoutSeconds: number;
  abortSignal?: AbortSignal;
  onStdout(chunk: string): void;
  onStderr(chunk: string): void;
}

// ---------------------------------------------------------------------------
// Labels — the exact-owner identity (crash discoverability is exact-owner
// scoped; broad scans are never the proof, F2/F3)
// ---------------------------------------------------------------------------

const DEFAULT_LABEL_PREFIX = "ecf.net001";

/** Exact label set for an owner + role (holder/workload). */
export function ownerLabels(
  owner: GatedWorkloadOwner,
  role: "holder" | "workload",
  prefix = DEFAULT_LABEL_PREFIX,
): Record<string, string> {
  const labels: Record<string, string> = {
    [`${prefix}.managed`]: "true",
    [`${prefix}.role`]: role,
    [`${prefix}.owner-kind`]: owner.kind,
  };
  if (owner.kind === "job") {
    labels[`${prefix}.job-id`] = owner.jobId;
    labels[`${prefix}.lease-id`] = owner.leaseId;
    labels[`${prefix}.epoch`] = String(owner.epoch);
  } else {
    labels[`${prefix}.env-id`] = owner.envId;
    labels[`${prefix}.owner-id`] = owner.ownerId;
    labels[`${prefix}.generation`] = String(owner.generation);
  }
  return labels;
}

/** Docker-name-safe fragment (deterministic; exact identity lives in labels). */
function nameFragment(raw: string): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  return s === "" ? "x" : s.slice(0, 48);
}

/** Deterministic exact container names for an owner (holder/workload). */
export function ociGatedContainerNames(owner: GatedWorkloadOwner): { holder: string; workload: string } {
  const id = owner.kind === "job" ? owner.jobId : owner.envId;
  return { holder: `ecfn1h-${nameFragment(id)}`, workload: `ecfn1w-${nameFragment(id)}` };
}

// ---------------------------------------------------------------------------
// Launch argv construction (NET001-P1/N1/K2/K5)
// ---------------------------------------------------------------------------

/**
 * §16.1/P9 defense-in-depth at the argv boundary: the builder REFUSES
 * credential-shaped keys even though the runner pre-scrubs (a builder caller
 * that forgot to scrub fails closed instead of leaking into the workload).
 */
const DENY_ENV_PATTERN = /(token|secret|credential|password|private[_-]?key|access[_-]?key|session[_-]?key)/i;

/**
 * The ONLY workload launch shape (K2: `--network container:<holderId>` is the
 * only network mode the builder can express; N1: no parameter can express
 * --privileged/--cap-add, host/bridge/none modes, a runtime socket or any
 * non-workspace host mount). Deterministic ordering (labels/env sorted) so the
 * P1 oracle can assert the exact argv.
 */
export function buildWorkloadArgv(opts: {
  workloadName: string;
  holderContainerId: string;
  labels: Record<string, string>;
  workspace: string;
  workdir?: string | null;
  env: Record<string, string>;
  imageRef: string;
  command: readonly string[];
  cli?: string;
}): string[] {
  // Identity is the digest, never a tag: the ref must be repository@sha256:<64>
  // (a registry host:port prefix stays constructible; a mutable tag never is).
  if (!opts.imageRef.includes("@sha256:")) {
    throw new EcfError("validation", `workload image ref must be repository@manifest_digest, got: ${opts.imageRef || "(empty)"}`);
  }
  if (opts.command.length === 0) {
    throw new EcfError("validation", "empty workload command");
  }
  for (const key of Object.keys(opts.env)) {
    if (DENY_ENV_PATTERN.test(key)) {
      throw new EcfError("validation", `credential-shaped env key refused at the argv boundary: ${key}`);
    }
  }
  let containerWorkdir = "/workspace";
  const rel = opts.workdir ?? null;
  if (rel !== null && rel !== "") {
    const norm = rel.replace(/\\/g, "/").replace(/\/+$/, "");
    if (
      norm.startsWith("/") ||
      /^[a-zA-Z]:/.test(norm) ||
      norm.split("/").some((seg) => seg === ".." || seg === "")
    ) {
      throw new EcfError("validation", `unsafe workload workdir (must be a safe relative path under /workspace): ${rel}`);
    }
    containerWorkdir = `/workspace/${norm}`;
  }
  const argv: string[] = [
    opts.cli ?? "docker",
    "run",
    "--name", opts.workloadName,
    "--network", `container:${opts.holderContainerId}`,
  ];
  for (const key of Object.keys(opts.labels).sort()) {
    argv.push("--label", `${key}=${opts.labels[key]}`);
  }
  argv.push("--cap-drop", "ALL", "--security-opt", "no-new-privileges");
  argv.push("-v", `${opts.workspace}:/workspace`);
  argv.push("-w", containerWorkdir);
  for (const key of Object.keys(opts.env).sort()) {
    argv.push("-e", `${key}=${opts.env[key]}`);
  }
  argv.push(opts.imageRef, ...opts.command);
  return argv;
}

// ---------------------------------------------------------------------------
// OciGatedRuntime
// ---------------------------------------------------------------------------

export class OciGatedRuntime implements OciGatedLaneRuntime {
  private readonly executor: GateExecutor;
  private readonly spawnFn: SpawnFn;
  private readonly holderImage: string;
  private readonly holderCommand: string[];
  private readonly gateRuntimeFactory: () => HolderTargetGateRuntime;
  private readonly warn: (message: string) => void;
  private readonly killGraceMs: number;
  private readonly deleteAttempts: number;
  private readonly labelPrefix: string;
  private readonly cli: string;

  constructor(opts: OciGatedRuntimeOptions) {
    this.executor = opts.executor;
    this.spawnFn = opts.spawnFn ?? (nodeSpawn as SpawnFn);
    this.holderImage = opts.holderImage;
    this.holderCommand = opts.holderCommand ?? ["sleep", "1000000"];
    this.gateRuntimeFactory = opts.gateRuntimeFactory;
    this.warn = opts.warn ?? (() => {});
    this.killGraceMs = opts.killGraceMs ?? 5000;
    this.deleteAttempts = opts.deleteAttempts ?? 3;
    this.labelPrefix = opts.labelPrefix ?? DEFAULT_LABEL_PREFIX;
    this.cli = opts.cli ?? "docker";
  }

  /**
   * ENV001-shaped capability descriptor (the bounded WIR001 seam; no
   * scheduling/routing is implemented here — WIR001 W2-R2 §B owns that).
   */
  capabilityDescriptor(): EnvironmentCapabilityDescriptor {
    const arch = process.arch === "x64" ? "amd64" : process.arch === "arm64" ? "arm64" : process.arch;
    return EnvironmentCapabilityDescriptorSchema.parse({
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: "1",
      tuples: [{ platform: `linux/${arch}`, network_enforcer: "n001-netns-nft" }],
    });
  }

  /** K7 support check: holder image configured ∧ declared platform compatible. */
  supports(resolution: RevisionBackedJobResolution): GatedOciSupportVerdict {
    if (this.holderImage.trim() === "") {
      return { supported: false, reason: "no trusted holder image configured (ECF_GATED_OCI_HOLDER_IMAGE unset)" };
    }
    if (resolution.platform !== undefined) {
      const host = this.capabilityDescriptor().tuples[0]?.platform ?? "";
      if (resolution.platform !== host) {
        return { supported: false, reason: `revision platform ${resolution.platform} does not match host capability ${host}` };
      }
    }
    return { supported: true };
  }

  /**
   * §7.4/§12.3 materialization with the P3/K6 POSITIVE digest binding: the
   * local image must carry `repository@manifest_digest` in RepoDigests (a
   * config-ID or tag observation is NOT accepted as identity proof).
   */
  async materialize(projection: {
    repository: string;
    manifest_digest: string;
  }): Promise<{ cacheHit: boolean; imageRef: string; imageId: string }> {
    const imageRef = `${projection.repository}@${projection.manifest_digest}`;
    let inspect = await this.executor.exec([this.cli, "image", "inspect", imageRef]);
    const cacheHit = inspect.code === 0;
    if (!cacheHit) {
      const pull = await this.executor.exec([this.cli, "pull", imageRef], { timeoutMs: 600_000 });
      if (pull.code !== 0) {
        throw new EcfError(
          "internal",
          `${this.cli} pull ${imageRef} failed (exit ${pull.code}): ${pull.stderr.trim().slice(0, 500)}`,
        );
      }
      inspect = await this.executor.exec([this.cli, "image", "inspect", imageRef]);
    }
    if (inspect.code !== 0) {
      throw new EcfError("internal", `${this.cli} image inspect ${imageRef} failed after materialize: ${inspect.stderr.trim().slice(0, 300)}`);
    }
    const doc = parseInspectOne(inspect.stdout, `image ${imageRef}`);
    const repoDigests = Array.isArray(doc.RepoDigests) ? doc.RepoDigests.map(String) : [];
    if (!repoDigests.includes(imageRef)) {
      throw new EcfError(
        "internal",
        `digest binding failed: local image RepoDigests ${JSON.stringify(repoDigests)} does not contain exactly ${imageRef} — refusing to treat a tag/config observation as digest identity (NET001-K6)`,
      );
    }
    const imageId = typeof doc.Id === "string" ? doc.Id : "";
    if (imageId === "") {
      throw new EcfError("internal", `image inspect ${imageRef} carried no .Id — the P3 binding chain cannot be recorded`);
    }
    return { cacheHit, imageRef, imageId };
  }

  /**
   * Trusted inert holder: `--network none` (dark by construction), resolver
   * config via --dns (propagated to joined workloads through Docker's
   * /etc/resolv.conf handling), exact owner labels. Returns the recorded
   * NetworkNamespaceTarget (facts to VERIFY, never to trust).
   */
  async createHolder(
    owner: GatedWorkloadOwner,
    opts: { resolverIps?: readonly string[] } = {},
  ): Promise<{ target: NetworkNamespaceTarget; holderName: string; holderId: string }> {
    const names = ociGatedContainerNames(owner);
    const holderName = names.holder;
    // Idempotent retry after a crashed attempt: exact-name leftover removal
    // (workload first — it joins the holder's namespace).
    await this.executor.exec([this.cli, "rm", "-f", names.workload]).catch(() => undefined);
    await this.executor.exec([this.cli, "rm", "-f", holderName]).catch(() => undefined);

    const labels = ownerLabels(owner, "holder", this.labelPrefix);
    const argv: string[] = [this.cli, "run", "-d", "--name", holderName, "--network", "none"];
    for (const ip of [...(opts.resolverIps ?? [])].sort()) argv.push("--dns", ip);
    for (const key of Object.keys(labels).sort()) argv.push("--label", `${key}=${labels[key]}`);
    argv.push(this.holderImage, ...this.holderCommand);
    const run = await this.executor.exec(argv);
    if (run.code !== 0) {
      throw new EcfError(
        "internal",
        `REFUSED_GATED_OCI_HOLDER_UNAVAILABLE: holder container start failed (exit ${run.code}): ${run.stderr.trim().slice(0, 300)}`,
      );
    }
    const inspect = await this.executor.exec([this.cli, "inspect", holderName]);
    if (inspect.code !== 0) {
      await this.removeExact(holderName);
      throw new EcfError("internal", `REFUSED_GATED_OCI_HOLDER_UNAVAILABLE: holder inspect failed: ${inspect.stderr.trim().slice(0, 300)}`);
    }
    const doc = parseInspectOne(inspect.stdout, `holder ${holderName}`);
    const state = (doc.State ?? {}) as { Pid?: unknown; Running?: unknown };
    const pid = typeof state.Pid === "number" ? state.Pid : 0;
    if (state.Running !== true || pid < 1) {
      await this.removeExact(holderName);
      throw new EcfError("internal", `REFUSED_GATED_OCI_HOLDER_UNAVAILABLE: holder not running (pid ${pid})`);
    }
    const inode = await observeNamespaceInode(this.executor, pid);
    if (inode === null) {
      await this.removeExact(holderName);
      throw new EcfError("internal", `REFUSED_GATED_OCI_HOLDER_UNAVAILABLE: holder netns inode not observable at /proc/${pid}/ns/net`);
    }
    const holderId = typeof doc.Id === "string" ? doc.Id : holderName;
    const target = NetworkNamespaceTargetSchema.parse({
      holderContainerId: holderId,
      namespacePid: pid,
      namespaceInode: inode,
      owner,
    });
    return { target, holderName, holderId };
  }

  /**
   * K1 owner leg: daemon-read holder labels must equal the exact expected
   * owner label set (compared per-key; docker itself adds no labels here).
   */
  async verifyHolderOwnership(
    target: NetworkNamespaceTarget,
  ): Promise<{ ok: true } | { ok: false; reason: "holder-missing" | "owner-mismatch"; detail: string }> {
    const inspect = await this.executor.exec([this.cli, "inspect", target.holderContainerId]);
    if (inspect.code !== 0) {
      return { ok: false, reason: "holder-missing", detail: `holder ${target.holderContainerId} not inspectable: ${inspect.stderr.trim().slice(0, 200)}` };
    }
    const doc = parseInspectOne(inspect.stdout, `holder ${target.holderContainerId}`);
    const config = (doc.Config ?? {}) as { Labels?: unknown };
    const live = (config.Labels ?? {}) as Record<string, string>;
    const expected = ownerLabels(target.owner, "holder", this.labelPrefix);
    for (const [key, want] of Object.entries(expected)) {
      if (live[key] !== want) {
        return {
          ok: false,
          reason: "owner-mismatch",
          detail: `holder label ${key}: expected ${JSON.stringify(want)}, daemon reports ${JSON.stringify(live[key] ?? null)}`,
        };
      }
    }
    return { ok: true };
  }

  /**
   * Full preparation, all BEFORE any workload process (K1): hard-cost
   * preflight first (no resources at all — N11), then materialize, holder,
   * complete N001 gate on the holder target (fresh exact readback + inode
   * equality at admission), then the owner match. Every refusal cleans up
   * what exists and throws a typed EcfError; zero workload process is ever
   * created here.
   */
  async prepare(req: OciGatedPrepareRequest): Promise<OciGatedPrepared> {
    const hardCost = req.hardCostCapability ?? { registered: false, capabilityId: null };
    if (req.intent === null) {
      throw new EcfError(
        "validation",
        "REFUSED_GATED_OCI_NO_GATE_INTENT: assignment carries no gate intent (spec.network + topology + enforcer identity) — refusing without any node resource",
      );
    }
    // Hard-cost preflight BEFORE any resource (N11): mirror of the legacy
    // installer precondition (same frozen validation + deterministic compile).
    try {
      validateNetworkSpec(req.spec);
      const policy = compileEgressPolicy(req.spec);
      const pre = installPrecondition(policy, hardCost);
      if (!pre.ok) {
        throw new EcfError("validation", `REFUSED_GATED_OCI_UNSUPPORTED_HARD_COST: ${pre.detail}`);
      }
    } catch (err) {
      if (err instanceof EcfError) throw err;
      throw new EcfError("validation", `REFUSED_GATED_OCI_COMPILE_FAILED: network spec validation failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const { cacheHit, imageRef, imageId } = await this.materialize(req.resolution.revision);
    const names = ociGatedContainerNames(req.owner);
    const holder = await this.createHolder(req.owner, { resolverIps: req.intent.topology.resolverIps });

    const gateRuntime = this.gateRuntimeFactory();
    const prepared = await gateRuntime.prepareNamespaceTarget({
      identity: req.identity,
      spec: req.spec,
      intent: req.intent,
      target: holder.target,
    });
    if (!prepared.admitted) {
      await this.removeExact(holder.holderName);
      throw new EcfError(
        "validation",
        `REFUSED_GATED_OCI_GATE: ${prepared.reason}: ${prepared.detail}`,
      );
    }
    // K1 owner leg — daemon labels must match the recorded owner BEFORE launch.
    const ownership = await this.verifyHolderOwnership(holder.target);
    if (!ownership.ok) {
      await prepared.failClose(`holder ownership check failed (${ownership.reason})`);
      await this.removeExact(holder.holderName);
      throw new EcfError("validation", `REFUSED_GATED_OCI_OWNER_MISMATCH: ${ownership.detail}`);
    }
    return {
      owner: req.owner,
      target: holder.target,
      holderName: holder.holderName,
      workloadName: names.workload,
      workspaceRoot: req.workspace,
      imageRef,
      imageId,
      cacheHit,
      gate: prepared,
    };
  }

  /**
   * Workload launch — the ONLY place a workload process is created. Re-checks
   * the recorded namespace identity (N12) and then spawns the exact argv from
   * buildWorkloadArgv. Timeout/abort drive a docker kill TERM → grace → KILL
   * ladder against the exact container name; the exit code is cross-read from
   * the daemon (container truth), not only from the CLI.
   */
  async launch(prepared: OciGatedPrepared, policy: OciGatedLaunchPolicy): Promise<RunResult> {
    const current = await verifyNamespaceTargetCurrent(this.executor, prepared.target);
    if (!current.ok) {
      throw new EcfError(
        "validation",
        `REFUSED_GATED_OCI_TARGET_STALE: namespace target not current at launch (${current.reason}: ${current.detail}) — refusing workload process creation (NET001-N12)`,
      );
    }
    const argv = buildWorkloadArgv({
      workloadName: prepared.workloadName,
      holderContainerId: prepared.target.holderContainerId,
      labels: ownerLabels(prepared.owner, "workload", this.labelPrefix),
      workspace: prepared.workspaceRoot,
      workdir: policy.workdir,
      env: policy.env,
      imageRef: prepared.imageRef,
      command: policy.command,
      cli: this.cli,
    });
    const result = await this.runAttached(prepared.workloadName, argv.slice(1), policy);
    return result;
  }

  /** Attached `docker run` with the exact-name kill ladder + exit cross-read. */
  private runAttached(
    workloadName: string,
    runArgs: readonly string[],
    policy: OciGatedLaunchPolicy,
  ): Promise<RunResult> {
    return new Promise<RunResult>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.spawnFn(this.cli, runArgs, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        reject(new EcfError("internal", `failed to spawn ${this.cli}: ${err instanceof Error ? err.message : String(err)}`));
        return;
      }
      let timedOut = false;
      let aborted = false;
      let killing = false;
      let settled = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;

      const kill = (reason: "timeout" | "abort"): void => {
        if (killing) return;
        killing = true;
        if (reason === "timeout") timedOut = true;
        else aborted = true;
        // Exact-name container kill (the daemon reaps the cgroup — the CLI is
        // only a stream). TERM, then KILL after the grace window.
        void this.executor.exec([this.cli, "kill", "--signal", "TERM", workloadName]).catch(() => undefined);
        graceTimer = setTimeout(() => {
          void this.executor.exec([this.cli, "kill", "--signal", "KILL", workloadName]).catch(() => undefined);
        }, this.killGraceMs);
      };

      const timeoutTimer = setTimeout(() => kill("timeout"), Math.max(1, Math.round(policy.timeoutSeconds * 1000)));
      const onAbort = (): void => kill("abort");
      if (policy.abortSignal) {
        if (policy.abortSignal.aborted) onAbort();
        else policy.abortSignal.addEventListener("abort", onAbort, { once: true });
      }
      const cleanupTimers = (): void => {
        clearTimeout(timeoutTimer);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        policy.abortSignal?.removeEventListener("abort", onAbort);
      };

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (d: unknown) => policy.onStdout(String(d)));
      child.stderr?.on("data", (d: unknown) => policy.onStderr(String(d)));
      child.on("error", (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        reject(new EcfError("internal", `${this.cli} run failed: ${err.message}`));
      });
      child.on("close", (cliCode: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        // Container-truth exit: the daemon's recorded State.ExitCode wins over
        // the CLI's propagated code whenever it is observable.
        void this.executor
          .exec([this.cli, "inspect", "--format", "{{.State.ExitCode}}", workloadName])
          .then((probe) => {
            const inspected = probe.code === 0 ? Number.parseInt(probe.stdout.trim(), 10) : Number.NaN;
            const exitCode = Number.isFinite(inspected) ? inspected : cliCode;
            resolve({
              exitCode,
              timedOut,
              aborted,
              signal: signal ?? (killing ? "SIGTERM" : undefined),
            });
          })
          .catch(() => {
            resolve({ exitCode: cliCode, timedOut, aborted, signal: signal ?? (killing ? "SIGTERM" : undefined) });
          });
      });
    });
  }

  /**
   * Verified teardown (K3): workload rm -f + inspect-verified absence ⇒
   * verified gate teardown (veth absent ∧ ecf_job table absent) ⇒ holder
   * rm -f + inspect-verified absence. Idempotent (first result cached); never
   * reports completion on an unverified absence.
   */
  private readonly tornDown = new WeakMap<OciGatedPrepared, OciGatedTeardownResult>();

  async teardown(prepared: OciGatedPrepared, reason: string): Promise<OciGatedTeardownResult> {
    const cached = this.tornDown.get(prepared);
    if (cached) return cached;
    const workloadAbsent = await this.removeExact(prepared.workloadName);
    const gate = await prepared.gate.teardown(reason);
    const holderAbsent = await this.removeExact(prepared.holderName);
    const result: OciGatedTeardownResult = {
      workloadAbsent,
      gate,
      holderAbsent,
      verified: workloadAbsent && gate.verified && holderAbsent,
    };
    this.tornDown.set(prepared, result);
    return result;
  }

  /** Exact-id `rm -f` + inspect-verified absence (never a label scan). */
  private async removeExact(name: string): Promise<boolean> {
    for (let i = 0; i < this.deleteAttempts; i++) {
      await this.executor.exec([this.cli, "rm", "-f", name]).catch(() => undefined);
      const check = await this.executor.exec([this.cli, "inspect", name]).catch(() => undefined);
      if (!check || check.code !== 0) return true;
    }
    this.warn(`container ${name} could not be verified absent after ${this.deleteAttempts} attempts`);
    return false;
  }
}

/** `docker [image] inspect` returns a JSON array with exactly one document. */
function parseInspectOne(stdout: string, what: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (Array.isArray(parsed) && parsed.length === 1 && typeof parsed[0] === "object" && parsed[0] !== null) {
      return parsed[0] as Record<string, unknown>;
    }
  } catch {
    /* fall through */
  }
  throw new EcfError("internal", `malformed inspect output for ${what}`);
}
