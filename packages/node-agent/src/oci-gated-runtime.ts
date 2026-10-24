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
 * Execution seams: one-shot host commands (docker inspect/pull/create/rm/kill,
 * readlink) go through the injected GateExecutor (same seam as GateRuntime);
 * the long-running attached `docker start -a <immutable-id>` goes through the
 * injectable SpawnFn for streamed output. No other I/O exists in this module.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import {
  compileEgressPolicy,
  EcfError,
  EnvironmentCapabilityDescriptorSchema,
  OciDigestSchema,
  WORKSPACE_CONTRACT_VERSION,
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
import { observeV06AgentServiceRunning } from "./v06-service-running-evidence.ts";
import type { V06AgentRunningProof } from "./v06-service-running-evidence.ts";
import type { V06NetworkProfile, V06DependencyAdapterBinding } from "../../contracts/src/v06-network.ts";
import { observeV06InstalledJobNetwork } from "./v06-installed-network.ts";
import type { V06ObservedRelay } from "./v06-installed-network.ts";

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
  platform?: string;
}

export interface RevisionBackedJobLane {
  resolve(assignment: JobAssignment): RevisionBackedJobResolution | null;
}

export type GatedOciSupportVerdict = { supported: true } | { supported: false; reason: string };

export interface HolderTargetGateRuntime {
  prepareNamespaceTarget(input: {
    identity: JobGateIdentity;
    spec: NetworkSpec;
    intent: GateIntent | null;
    target: NetworkNamespaceTarget;
  }): Promise<AdmittedGate | GateRefusal>;
}

export interface OciGatedRuntimeOptions {
  executor: GateExecutor;
  spawnFn?: SpawnFn;
  holderImage: string;
  holderCommand?: string[];
  gateRuntimeFactory: () => HolderTargetGateRuntime;
  /** Actual Agent-local Cell identity + live relay readback, not caller-supplied. */
  v06NetworkCellId?: string;
  observeV06Relay?: () => Promise<V06ObservedRelay | null>;
  warn?: (message: string) => void;
  killGraceMs?: number;
  deleteAttempts?: number;
  labelPrefix?: string;
  cli?: string;
}

export interface OciGatedPrepareRequest {
  identity: JobGateIdentity;
  owner: GatedWorkloadOwner;
  spec: NetworkSpec;
  intent: GateIntent | null;
  resolution: RevisionBackedJobResolution;
  workspace: string;
  hardCostCapability?: { registered: boolean; capabilityId: string | null };
  /** v0.6 opt-in requires the existing physical gate + live relay readback.
   * No new network authority; X01 must supply CP-authenticated binding. */
  v06Network?: { profile: V06NetworkProfile; binding: V06DependencyAdapterBinding };
}

export interface OciGatedPrepared {
  owner: GatedWorkloadOwner;
  target: NetworkNamespaceTarget;
  holderName: string;
  workloadName: string;
  /** Immutable daemon identity returned by docker create for the current workload. */
  workloadContainerId: string | null;
  workspaceRoot: string;
  imageRef: string;
  imageId: string;
  cacheHit: boolean;
  gate: AdmittedGate;
  v06Network?: { profile: V06NetworkProfile; binding: V06DependencyAdapterBinding };
}

export interface OciGatedTeardownResult {
  workloadAbsent: boolean;
  gate: TeardownResult;
  holderAbsent: boolean;
  verified: boolean;
}

export interface OciGatedLaneRuntime {
  supports(resolution: RevisionBackedJobResolution): GatedOciSupportVerdict;
  prepare(req: OciGatedPrepareRequest): Promise<OciGatedPrepared>;
  launch(prepared: OciGatedPrepared, policy: OciGatedLaunchPolicy): Promise<RunResult>;
  teardown(prepared: OciGatedPrepared, reason: string): Promise<OciGatedTeardownResult>;
}

export interface OciGatedLaunchPolicy {
  command: readonly string[];
  env: Record<string, string>;
  workdir?: string | null;
  timeoutSeconds: number;
  abortSignal?: AbortSignal;
  onStdout(chunk: string): void;
  onStderr(chunk: string): void;
  /** E01 optional trusted post-launch observer, configured only by the
   * existing ENV003 Service owner. Never accepts app-supplied proof or a
   * second scheduler. No acknowledgement is a health/READY declaration. */
  v06ServiceRunning?: {
    service_id: string;
    execution_id: string;
    lease_id: string;
    epoch: number;
    agent_incarnation_id: string;
    publishVerified: (proof: V06AgentRunningProof) => Promise<void>;
  };
}

/** #538 Service RUNNING proof retries: a Docker spawn is not readiness.
 * Transient CP denials/transport failures and an initially unready container
 * can converge only after another FRESH Docker/namespace/gate observation;
 * a converged proof can also arrive later than the old five-probe ~1s window
 * allowed. The budget is bounded three ways — a stated maximum of 30 fresh
 * observations, exponential backoff, and caller liveness — so it is neither
 * the old give-up-early loop nor an unbounded background poller. Every
 * attempt observes anew and publishes only a newly observed proof: a lost or
 * denied publication is never treated as admission, and a CP refusal is
 * retried only while the caller is still live; the verified CP
 * acknowledgement (publish resolves) ends the loop. */
export async function retryV06ServiceRunning(input: {
  observe: () => Promise<V06AgentRunningProof | null>;
  publish: (proof: V06AgentRunningProof) => Promise<void>;
  shouldContinue: () => boolean;
  sleep?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  for (let attempt = 0; attempt < 30 && input.shouldContinue(); attempt++) {
    try {
      const proof = await input.observe();
      if (proof != null && input.shouldContinue()) {
        await input.publish(proof);
        return true;
      }
    } catch {
      // A lost report is NOT an admission. No public Service route can become
      // READY without the CP's independent CAS/currentness verdict.
    }
    if (attempt < 29 && input.shouldContinue()) {
      await sleep(Math.min(200 * 2 ** Math.min(attempt, 4), 3000));
    }
  }
  return false;
}

const DEFAULT_LABEL_PREFIX = "ecf.net001";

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

function nameFragment(raw: string): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  return s === "" ? "x" : s.slice(0, 48);
}

export function ociGatedContainerNames(owner: GatedWorkloadOwner): { holder: string; workload: string } {
  const id = owner.kind === "job" ? owner.jobId : owner.envId;
  return { holder: `ecfn1h-${nameFragment(id)}`, workload: `ecfn1w-${nameFragment(id)}` };
}

export function isDigestPinnedImageRef(imageRef: string): boolean {
  if (imageRef === "" || imageRef !== imageRef.trim() || /\s/.test(imageRef)) return false;
  const at = imageRef.lastIndexOf("@");
  if (at <= 0 || at !== imageRef.indexOf("@")) return false;
  const repository = imageRef.slice(0, at);
  const digest = imageRef.slice(at + 1);
  if (!OciDigestSchema.safeParse(digest).success) return false;
  const leaf = repository.slice(repository.lastIndexOf("/") + 1);
  return repository !== "" && leaf !== "" && !leaf.includes(":");
}

const DENY_ENV_PATTERN = /(token|secret|credential|password|private[_-]?key|access[_-]?key|session[_-]?key)/i;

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
  if (!isDigestPinnedImageRef(opts.imageRef)) {
    throw new EcfError("validation", `workload image ref must be repository@manifest_digest, got: ${opts.imageRef || "(empty)"}`);
  }
  if (opts.command.length === 0) throw new EcfError("validation", "empty workload command");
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
  const argv: string[] = [opts.cli ?? "docker", "create", "--name", opts.workloadName, "--network", `container:${opts.holderContainerId}`];
  for (const key of Object.keys(opts.labels).sort()) argv.push("--label", `${key}=${opts.labels[key]}`);
  argv.push("--cap-drop", "ALL", "--security-opt", "no-new-privileges");
  argv.push("-v", `${opts.workspace}:/workspace`);
  argv.push("-w", containerWorkdir);
  for (const key of Object.keys(opts.env).sort()) argv.push("-e", `${key}=${opts.env[key]}`);
  argv.push(opts.imageRef, ...opts.command);
  return argv;
}

type ContainerOwnershipVerdict =
  | { ok: true }
  | { ok: false; reason: "container-missing" | "owner-mismatch"; detail: string };

export class OciGatedRuntime implements OciGatedLaneRuntime {
  private readonly executor: GateExecutor;
  private readonly spawnFn: SpawnFn;
  private readonly holderImage: string;
  private readonly holderCommand: string[];
  private readonly gateRuntimeFactory: () => HolderTargetGateRuntime;
  private readonly v06NetworkCellId: string | undefined;
  private readonly observeV06Relay: (() => Promise<V06ObservedRelay | null>) | undefined;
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
    this.v06NetworkCellId = opts.v06NetworkCellId;
    this.observeV06Relay = opts.observeV06Relay;
    this.warn = opts.warn ?? (() => {});
    this.killGraceMs = opts.killGraceMs ?? 5000;
    this.deleteAttempts = opts.deleteAttempts ?? 3;
    this.labelPrefix = opts.labelPrefix ?? DEFAULT_LABEL_PREFIX;
    this.cli = opts.cli ?? "docker";
  }

  capabilityDescriptor(): EnvironmentCapabilityDescriptor {
    const arch = process.arch === "x64" ? "amd64" : process.arch === "arm64" ? "arm64" : process.arch;
    return EnvironmentCapabilityDescriptorSchema.parse({
      protocol: "runx-environment",
      protocol_version: "1",
      // Composition-Completion-2 (#225): the advertised workspace contract is
      // the CHK001 canonical this runtime actually enforces (the owner
      // Workspace Root seed validation in environment-runner prepare runs
      // validateWorkspaceSeed against exactly WORKSPACE_CONTRACT_VERSION). The
      // previous "1" was a NET001-B1 placeholder that contradicted the
      // enforced contract and made the ENV003 exact-match capability
      // negotiation refuse this runtime against every API002-created
      // environment (the gateway pins the same CHK001 canonical into the
      // ENV002 row) — live-verified at the #225 candidate on the WSL tuple.
      workspace_contract_version: WORKSPACE_CONTRACT_VERSION,
      tuples: [{ platform: `linux/${arch}`, network_enforcer: "n001-netns-nft" }],
    });
  }

  supports(resolution: RevisionBackedJobResolution): GatedOciSupportVerdict {
    if (!isDigestPinnedImageRef(this.holderImage)) {
      return { supported: false, reason: "trusted holder image must be an immutable repository@sha256:<64 lowercase hex> reference" };
    }
    if (resolution.platform !== undefined) {
      const host = this.capabilityDescriptor().tuples[0]?.platform ?? "";
      if (resolution.platform !== host) {
        return { supported: false, reason: `revision platform ${resolution.platform} does not match host capability ${host}` };
      }
    }
    return { supported: true };
  }

  async materialize(projection: {
    repository: string;
    manifest_digest: string;
  }): Promise<{ cacheHit: boolean; imageRef: string; imageId: string }> {
    const imageRef = `${projection.repository}@${projection.manifest_digest}`;
    if (!isDigestPinnedImageRef(imageRef)) throw new EcfError("validation", `invalid immutable runtime image identity: ${imageRef}`);
    let inspect = await this.executor.exec([this.cli, "image", "inspect", imageRef]);
    const cacheHit = inspect.code === 0;
    if (!cacheHit) {
      const pull = await this.executor.exec([this.cli, "pull", imageRef], { timeoutMs: 600_000 });
      if (pull.code !== 0) {
        throw new EcfError("internal", `${this.cli} pull ${imageRef} failed (exit ${pull.code}): ${pull.stderr.trim().slice(0, 500)}`);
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
    if (imageId === "") throw new EcfError("internal", `image inspect ${imageRef} carried no .Id — the P3 binding chain cannot be recorded`);
    return { cacheHit, imageRef, imageId };
  }

  async createHolder(
    owner: GatedWorkloadOwner,
    opts: { resolverIps?: readonly string[] } = {},
  ): Promise<{ target: NetworkNamespaceTarget; holderName: string; holderId: string }> {
    if (!isDigestPinnedImageRef(this.holderImage)) {
      throw new EcfError(
        "validation",
        `REFUSED_GATED_OCI_HOLDER_IMAGE_INVALID: trusted holder image must be repository@sha256:<64 lowercase hex>; got ${this.holderImage || "(empty)"}`,
      );
    }
    const names = ociGatedContainerNames(owner);
    const holderName = names.holder;
    const labels = ownerLabels(owner, "holder", this.labelPrefix);
    const argv: string[] = [this.cli, "run", "-d", "--name", holderName, "--network", "none"];
    for (const ip of [...(opts.resolverIps ?? [])].sort()) argv.push("--dns", ip);
    for (const key of Object.keys(labels).sort()) argv.push("--label", `${key}=${labels[key]}`);
    argv.push(this.holderImage, ...this.holderCommand);
    const run = await this.executor.exec(argv);
    if (run.code !== 0) {
      const collision = /already in use|container name.*conflict|conflict.*container name/i.test(run.stderr);
      throw new EcfError(
        collision ? "validation" : "internal",
        collision
          ? `REFUSED_GATED_OCI_NAME_COLLISION: holder name ${holderName} is already occupied; no existing container was inspected destructively or removed`
          : `REFUSED_GATED_OCI_HOLDER_UNAVAILABLE: holder container start failed (exit ${run.code}): ${run.stderr.trim().slice(0, 300)}`,
      );
    }
    const holderId = run.stdout.trim().split(/\s+/)[0] ?? "";
    if (holderId === "") throw new EcfError("internal", "REFUSED_GATED_OCI_HOLDER_UNAVAILABLE: docker run returned no immutable container ID");
    const inspect = await this.executor.exec([this.cli, "inspect", holderId]);
    if (inspect.code !== 0) {
      throw new EcfError("internal", `REFUSED_GATED_OCI_HOLDER_UNAVAILABLE: holder ID ${holderId} not inspectable: ${inspect.stderr.trim().slice(0, 300)}`);
    }
    const doc = parseInspectOne(inspect.stdout, `holder ${holderId}`);
    if (typeof doc.Id !== "string" || doc.Id !== holderId) {
      throw new EcfError("internal", `REFUSED_GATED_OCI_HOLDER_UNAVAILABLE: holder inspect identity mismatch for ${holderId}`);
    }
    const state = (doc.State ?? {}) as { Pid?: unknown; Running?: unknown };
    const pid = typeof state.Pid === "number" ? state.Pid : 0;
    if (state.Running !== true || pid < 1) {
      await this.removeExact(holderId, owner, "holder");
      throw new EcfError("internal", `REFUSED_GATED_OCI_HOLDER_UNAVAILABLE: holder not running (pid ${pid})`);
    }
    const inode = await observeNamespaceInode(this.executor, pid);
    if (inode === null) {
      await this.removeExact(holderId, owner, "holder");
      throw new EcfError("internal", `REFUSED_GATED_OCI_HOLDER_UNAVAILABLE: holder netns inode not observable at /proc/${pid}/ns/net`);
    }
    const target = NetworkNamespaceTargetSchema.parse({ holderContainerId: holderId, namespacePid: pid, namespaceInode: inode, owner });
    return { target, holderName, holderId };
  }

  private async verifyContainerOwnership(
    containerId: string,
    owner: GatedWorkloadOwner,
    role: "holder" | "workload",
  ): Promise<ContainerOwnershipVerdict> {
    const inspect = await this.executor.exec([this.cli, "inspect", containerId]);
    if (inspect.code !== 0) {
      return { ok: false, reason: "container-missing", detail: `${role} ${containerId} not inspectable: ${inspect.stderr.trim().slice(0, 200)}` };
    }
    const doc = parseInspectOne(inspect.stdout, `${role} ${containerId}`);
    if (typeof doc.Id !== "string" || doc.Id !== containerId) {
      return { ok: false, reason: "owner-mismatch", detail: `${role} immutable ID mismatch for ${containerId}` };
    }
    const config = (doc.Config ?? {}) as { Labels?: unknown };
    const live = (config.Labels ?? {}) as Record<string, string>;
    const expected = ownerLabels(owner, role, this.labelPrefix);
    for (const [key, want] of Object.entries(expected)) {
      if (live[key] !== want) {
        return {
          ok: false,
          reason: "owner-mismatch",
          detail: `${role} ${containerId} label ${key}: expected ${JSON.stringify(want)}, daemon reports ${JSON.stringify(live[key] ?? null)}`,
        };
      }
    }
    return { ok: true };
  }

  async verifyHolderOwnership(
    target: NetworkNamespaceTarget,
  ): Promise<{ ok: true } | { ok: false; reason: "holder-missing" | "owner-mismatch"; detail: string }> {
    const verdict = await this.verifyContainerOwnership(target.holderContainerId, target.owner, "holder");
    if (verdict.ok) return verdict;
    return {
      ok: false,
      reason: verdict.reason === "container-missing" ? "holder-missing" : "owner-mismatch",
      detail: verdict.detail,
    };
  }

  async prepare(req: OciGatedPrepareRequest): Promise<OciGatedPrepared> {
    const hardCost = req.hardCostCapability ?? { registered: false, capabilityId: null };
    if (req.intent === null) {
      throw new EcfError(
        "validation",
        "REFUSED_GATED_OCI_NO_GATE_INTENT: assignment carries no gate intent (spec.network + topology + enforcer identity) — refusing without any node resource",
      );
    }
    try {
      validateNetworkSpec(req.spec);
      const policy = compileEgressPolicy(req.spec);
      const pre = installPrecondition(policy, hardCost);
      if (!pre.ok) throw new EcfError("validation", `REFUSED_GATED_OCI_UNSUPPORTED_HARD_COST: ${pre.detail}`);
    } catch (err) {
      if (err instanceof EcfError) throw err;
      throw new EcfError("validation", `REFUSED_GATED_OCI_COMPILE_FAILED: network spec validation failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const support = this.supports(req.resolution);
    if (!support.supported) throw new EcfError("validation", `REFUSED_GATED_OCI_CAPABILITY_UNSUPPORTED: ${support.reason}`);
    const { cacheHit, imageRef, imageId } = await this.materialize(req.resolution.revision);
    const names = ociGatedContainerNames(req.owner);
    const holder = await this.createHolder(req.owner, { resolverIps: req.intent.topology.resolverIps });

    const gateRuntime = this.gateRuntimeFactory();
    const prepared = await gateRuntime.prepareNamespaceTarget({ identity: req.identity, spec: req.spec, intent: req.intent, target: holder.target });
    if (!prepared.admitted) {
      await this.removeExact(holder.holderId, req.owner, "holder");
      throw new EcfError("validation", `REFUSED_GATED_OCI_GATE: ${prepared.reason}: ${prepared.detail}`);
    }
    const ownership = await this.verifyHolderOwnership(holder.target);
    if (!ownership.ok) {
      await prepared.failClose(`holder ownership check failed (${ownership.reason})`);
      if (ownership.reason === "holder-missing") await this.removeExact(holder.holderId, req.owner, "holder");
      throw new EcfError("validation", `REFUSED_GATED_OCI_OWNER_MISMATCH: ${ownership.detail}`);
    }
    return {
      owner: req.owner,
      target: holder.target,
      holderName: holder.holderName,
      workloadName: names.workload,
      workloadContainerId: null,
      workspaceRoot: req.workspace,
      imageRef,
      imageId,
      cacheHit,
      gate: prepared,
      ...(req.v06Network != null ? { v06Network: req.v06Network } : {}),
    };
  }

  /** E01: inspect the SAME prepared live OCI execution after launch through
   * the trusted node runtime. Never equate launch intent or queue ACK with
   * running health; external callers only see a positive physical snapshot.
   */
  async observeV06ServiceRunning(
    prepared: OciGatedPrepared,
    input: {
      service_id: string;
      execution_id: string;
      lease_id: string;
      epoch: number;
      agent_incarnation_id: string;
      now?: () => string;
    },
  ): Promise<V06AgentRunningProof | null> {
    return observeV06AgentServiceRunning({
      ...input, prepared, executor: this.executor,
      now: input.now ?? (() => new Date().toISOString()),
    });
  }

  async launch(prepared: OciGatedPrepared, policy: OciGatedLaunchPolicy): Promise<RunResult> {
    const current = await verifyNamespaceTargetCurrent(this.executor, prepared.target);
    if (!current.ok) {
      throw new EcfError(
        "validation",
        `REFUSED_GATED_OCI_TARGET_STALE: namespace target not current at launch (${current.reason}: ${current.detail}) — refusing workload process creation (NET001-N12)`,
      );
    }
    const holderOwnership = await this.verifyHolderOwnership(prepared.target);
    if (!holderOwnership.ok) throw new EcfError("validation", `REFUSED_GATED_OCI_OWNER_MISMATCH: ${holderOwnership.detail}`);

    if (prepared.v06Network != null) {
      if (this.v06NetworkCellId == null || this.observeV06Relay == null) {
        await prepared.gate.failClose("v0.6 installed network verifier missing");
        throw new EcfError("validation", "REFUSED_V06_NETWORK_UNAVAILABLE");
      }
      const receipt = await observeV06InstalledJobNetwork({
        profile: prepared.v06Network.profile, binding: prepared.v06Network.binding,
        admitted_gate: prepared.gate, cell_id: this.v06NetworkCellId,
        observeRelay: this.observeV06Relay,
      });
      if (receipt == null) {
        await prepared.gate.failClose("v0.6 installed network or live relay drift");
        throw new EcfError("validation", "REFUSED_V06_NETWORK_POLICY_DRIFT");
      }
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
    const create = await this.executor.exec(argv);
    if (create.code !== 0) {
      const collision = /already in use|container name.*conflict|conflict.*container name/i.test(create.stderr);
      throw new EcfError(
        collision ? "validation" : "internal",
        collision
          ? `REFUSED_GATED_OCI_NAME_COLLISION: workload name ${prepared.workloadName} is already occupied; no existing container was inspected destructively or removed`
          : `REFUSED_GATED_OCI_WORKLOAD_CREATE_FAILED: docker create failed (exit ${create.code}): ${create.stderr.trim().slice(0, 300)}`,
      );
    }
    const workloadId = create.stdout.trim().split(/\s+/)[0] ?? "";
    if (workloadId === "") throw new EcfError("internal", "REFUSED_GATED_OCI_WORKLOAD_CREATE_FAILED: docker create returned no immutable container ID");
    prepared.workloadContainerId = workloadId;

    const workloadOwnership = await this.verifyContainerOwnership(workloadId, prepared.owner, "workload");
    if (!workloadOwnership.ok) throw new EcfError("validation", `REFUSED_GATED_OCI_OWNER_MISMATCH: ${workloadOwnership.detail}`);
    const currentAfterCreate = await verifyNamespaceTargetCurrent(this.executor, prepared.target);
    if (!currentAfterCreate.ok) {
      await this.removeExact(workloadId, prepared.owner, "workload");
      throw new EcfError(
        "validation",
        `REFUSED_GATED_OCI_TARGET_STALE: namespace target changed before workload start (${currentAfterCreate.reason}: ${currentAfterCreate.detail})`,
      );
    }
    const holderAfterCreate = await this.verifyHolderOwnership(prepared.target);
    if (!holderAfterCreate.ok) {
      await this.removeExact(workloadId, prepared.owner, "workload");
      throw new EcfError("validation", `REFUSED_GATED_OCI_OWNER_MISMATCH: ${holderAfterCreate.detail}`);
    }
    return this.runAttached(prepared, policy);
  }

  private runAttached(prepared: OciGatedPrepared, policy: OciGatedLaunchPolicy): Promise<RunResult> {
    const workloadId = prepared.workloadContainerId;
    if (workloadId === null) return Promise.reject(new EcfError("internal", "workload immutable ID missing before docker start"));
    return new Promise<RunResult>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.spawnFn(this.cli, ["start", "-a", workloadId], { shell: false, stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        reject(new EcfError("internal", `failed to spawn ${this.cli}: ${err instanceof Error ? err.message : String(err)}`));
        return;
      }
      let timedOut = false;
      let aborted = false;
      let killing = false;
      let settled = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout>;

      const onAbort = (): void => kill("abort");
      const cleanupTimers = (): void => {
        clearTimeout(timeoutTimer);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        policy.abortSignal?.removeEventListener("abort", onAbort);
      };
      const failKill = (err: unknown): void => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        reject(err instanceof EcfError ? err : new EcfError("internal", String(err)));
      };
      const kill = (reason: "timeout" | "abort"): void => {
        if (killing || settled) return;
        killing = true;
        if (reason === "timeout") timedOut = true;
        else aborted = true;
        void this.signalExact(prepared, "TERM")
          .then(() => {
            graceTimer = setTimeout(() => {
              void this.signalExact(prepared, "KILL").catch(failKill);
            }, this.killGraceMs);
          })
          .catch(failKill);
      };

      timeoutTimer = setTimeout(() => kill("timeout"), Math.max(1, Math.round(policy.timeoutSeconds * 1000)));
      if (policy.abortSignal) {
        if (policy.abortSignal.aborted) onAbort();
        else policy.abortSignal.addEventListener("abort", onAbort, { once: true });
      }
      if (policy.v06ServiceRunning != null) {
        const report = policy.v06ServiceRunning;
        // Docker CLI process spawn is NOT proof the container is running.
        // Every attempt inspects the actual live container, holder netns and
        // nft gate freshly before publishing an exact-owner Agent proof.
        // The CP may temporarily refuse while the Service START receipt and
        // owner converge; retries stop on the authenticated READY
        // acknowledgement, workload terminal/abort, or the bounded budget.
        child.once("spawn", () => {
          const began = Date.now();
          void retryV06ServiceRunning({
            observe: () => this.observeV06ServiceRunning(prepared, report),
            publish: proof => report.publishVerified(proof),
            shouldContinue: () => !settled && !killing && Date.now() - began < 60_000,
          });
        });
      }
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (d: unknown) => policy.onStdout(String(d)));
      child.stderr?.on("data", (d: unknown) => policy.onStderr(String(d)));
      child.on("error", (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        reject(new EcfError("internal", `${this.cli} start failed: ${err.message}`));
      });
      child.on("close", (cliCode: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        void this.executor
          .exec([this.cli, "inspect", "--format", "{{.State.ExitCode}}", workloadId])
          .then((probe) => {
            const inspected = probe.code === 0 ? Number.parseInt(probe.stdout.trim(), 10) : Number.NaN;
            const exitCode = Number.isFinite(inspected) ? inspected : cliCode;
            resolve({ exitCode, timedOut, aborted, signal: signal ?? (killing ? "SIGTERM" : undefined) });
          })
          .catch(() => resolve({ exitCode: cliCode, timedOut, aborted, signal: signal ?? (killing ? "SIGTERM" : undefined) }));
      });
    });
  }

  private async signalExact(prepared: OciGatedPrepared, signal: "TERM" | "KILL"): Promise<void> {
    const id = prepared.workloadContainerId;
    if (id === null) return;
    const ownership = await this.verifyContainerOwnership(id, prepared.owner, "workload");
    if (!ownership.ok) {
      if (ownership.reason === "container-missing") return;
      throw new EcfError("validation", `REFUSED_GATED_OCI_OWNER_MISMATCH: refusing docker kill ${signal} for ${id}: ${ownership.detail}`);
    }
    const out = await this.executor.exec([this.cli, "kill", "--signal", signal, id]);
    if (out.code !== 0 && !/not running|no such container/i.test(out.stderr)) {
      throw new EcfError("internal", `docker kill ${signal} ${id} failed: ${out.stderr.trim().slice(0, 300)}`);
    }
  }

  private readonly tornDown = new WeakMap<OciGatedPrepared, OciGatedTeardownResult>();

  async teardown(prepared: OciGatedPrepared, reason: string): Promise<OciGatedTeardownResult> {
    const cached = this.tornDown.get(prepared);
    if (cached) return cached;
    const workloadAbsent = await this.removeExact(prepared.workloadContainerId, prepared.owner, "workload");
    const gate = await prepared.gate.teardown(reason);
    const holderAbsent = await this.removeExact(prepared.target.holderContainerId, prepared.owner, "holder");
    const result: OciGatedTeardownResult = { workloadAbsent, gate, holderAbsent, verified: workloadAbsent && gate.verified && holderAbsent };
    this.tornDown.set(prepared, result);
    return result;
  }

  private async removeExact(
    containerId: string | null,
    owner: GatedWorkloadOwner,
    role: "holder" | "workload",
  ): Promise<boolean> {
    if (containerId === null) return true;
    for (let i = 0; i < this.deleteAttempts; i++) {
      const ownership = await this.verifyContainerOwnership(containerId, owner, role);
      if (!ownership.ok) {
        if (ownership.reason === "container-missing") return true;
        throw new EcfError("validation", `REFUSED_GATED_OCI_OWNER_MISMATCH: refusing docker rm for ${containerId}: ${ownership.detail}`);
      }
      await this.executor.exec([this.cli, "rm", "-f", containerId]).catch(() => undefined);
      const check = await this.executor.exec([this.cli, "inspect", containerId]).catch(() => undefined);
      if (!check || check.code !== 0) return true;
    }
    this.warn(`container ${containerId} could not be verified absent after ${this.deleteAttempts} attempts`);
    return false;
  }
}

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
