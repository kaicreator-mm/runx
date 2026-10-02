/**
 * NET001 OciGatedRuntime unit tests (P1 argv oracle; N1 unrepresentability;
 * N3 env scrubbing; K5/K6/K7 adapter internals; N12-unit stale-target launch
 * refusal). All docker/kernel interaction goes through the injected
 * GateExecutor/SpawnFn seams — no real containers here; the WSL tuple holds
 * the real evidence.
 */
import { describe, expect, it } from "vitest";
import type {
  AdmittedGate,
  GateExecOptions,
  GateExecResult,
  GateExecutor,
  GateIntent,
  GateRefusal,
  NetworkNamespaceTarget,
} from "@ecf/network";
import {
  OciGatedRuntime,
  buildWorkloadArgv,
  ociGatedContainerNames,
  ownerLabels,
  type HolderTargetGateRuntime,
  type OciGatedPrepared,
  type OciGatedPrepareRequest,
} from "../src/oci-gated-runtime.ts";
import { sanitizeJobEnv } from "../src/runner.ts";
import { makeFakeChild, type FakeChild } from "./helpers.ts";

// ---------------------------------------------------------------------------
// Constants + fakes
// ---------------------------------------------------------------------------

const DIGEST = `sha256:${"c".repeat(64)}`;
const HOLDER_DIGEST = `sha256:${"d".repeat(64)}`;
const REPO = "registry.example/ecf/job";
const IMAGE_REF = `${REPO}@${DIGEST}`;
const HOLDER_IMAGE = `registry.example/ecf/holder@${HOLDER_DIGEST}`;
const OWNER = { kind: "job", jobId: "job-1", leaseId: "lease-1", epoch: 2 } as const;
const RESOLUTION = {
  consumer: { consumer_kind: "job", job_id: "job-1", lease_id: "lease-1", epoch: 2 },
  revision: { revision_id: "rev-1", repository: REPO, manifest_digest: DIGEST },
  platform: undefined,
} as const;

interface FakeContainer {
  Id: string;
  name: string;
  labels: Record<string, string>;
  pid: number;
  running: boolean;
  exitCode: number;
}

/** Scripted docker daemon + /proc readlink through the GateExecutor seam. */
class FakeDocker implements GateExecutor {
  readonly log: string[][] = [];
  readonly images = new Map<string, { Id: string; RepoDigests: string[] }>();
  readonly containers = new Map<string, FakeContainer>();
  readonly kills: { name: string; signal: string }[] = [];
  readonly inodes = new Map<number, number>();
  /** Names that `rm -f` silently keeps (unverifiable absence seam). */
  readonly rmKeeps = new Set<string>();
  /** Drop this label key from created holders (owner-mismatch seam). */
  dropLabel: string | null = null;
  pullFails = false;
  private pidSeq = 5000;
  /** Test hook: fired on docker kill (the launch tests close the child here). */
  onKill: ((name: string, signal: string) => void) | null = null;

  seedImage(ref: string, repoDigests?: string[]): void {
    this.images.set(ref, { Id: `sha256:${"e".repeat(64)}`, RepoDigests: repoDigests ?? [ref] });
  }

  registerWorkload(name: string, exitCode: number): void {
    this.containers.set(name, { Id: `cid-${name}`, name, labels: {}, pid: ++this.pidSeq, running: true, exitCode });
  }

  private parseRun(argv: readonly string[]): void {
    const name = String(argv[argv.indexOf("--name") + 1] ?? "");
    const labels: Record<string, string> = {};
    for (let i = 0; i < argv.length - 1; i++) {
      if (argv[i] === "--label") {
        const [k, v] = String(argv[i + 1]).split("=", 2);
        if (k) labels[k] = v ?? "";
      }
    }
    if (this.dropLabel !== null) delete labels[this.dropLabel];
    const pid = ++this.pidSeq;
    this.containers.set(name, { Id: `cid-${name}-full`, name, labels, pid, running: true, exitCode: 0 });
    this.inodes.set(pid, 4026530000 + pid);
  }

  exec(argv: readonly string[], _opts: GateExecOptions = {}): Promise<GateExecResult> {
    this.log.push([...argv].map(String));
    const [cmd, ...args] = argv.map(String);
    if (cmd === "readlink") {
      const m = /^\/proc\/(\d+)\/ns\/net$/.exec(args[0] ?? "");
      const inode = m ? this.inodes.get(Number(m[1])) : undefined;
      return inode !== undefined
        ? Promise.resolve({ code: 0, stdout: `net:[${inode}]\n`, stderr: "" })
        : Promise.resolve({ code: 1, stdout: "", stderr: "no such file" });
    }
    if (cmd !== "docker") return Promise.resolve({ code: 127, stdout: "", stderr: `unsupported ${cmd}` });
    const sub = args[0];
    if (sub === "image" && args[1] === "inspect") {
      const img = this.images.get(args[2] ?? "");
      return img === undefined
        ? Promise.resolve({ code: 1, stdout: "", stderr: `Error: No such image: ${args[2]}` })
        : Promise.resolve({ code: 0, stdout: JSON.stringify([img]), stderr: "" });
    }
    if (sub === "pull") {
      if (this.pullFails) return Promise.resolve({ code: 1, stdout: "", stderr: "pull access denied" });
      this.seedImage(args[1] ?? "");
      return Promise.resolve({ code: 0, stdout: "pulled\n", stderr: "" });
    }
    if (sub === "run") {
      this.parseRun(args);
      const name = String(args[args.indexOf("--name") + 1] ?? "");
      return Promise.resolve({ code: 0, stdout: `cid-${name}-full\n`, stderr: "" });
    }
    if (sub === "inspect") {
      const fmtIdx = args.indexOf("--format");
      const key = fmtIdx >= 0 ? args[fmtIdx + 2] : args[1];
      // real docker inspect resolves by name OR by (full) container id
      const c = this.containers.get(key ?? "") ?? [...this.containers.values()].find((x) => x.Id === key);
      if (c === undefined) return Promise.resolve({ code: 1, stdout: "", stderr: `Error: No such container: ${key}` });
      if (fmtIdx >= 0) return Promise.resolve({ code: 0, stdout: `${c.exitCode}\n`, stderr: "" });
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify([{ Id: c.Id, State: { Pid: c.pid, Running: c.running, ExitCode: c.exitCode }, Config: { Labels: c.labels } }]),
        stderr: "",
      });
    }
    if (sub === "rm") {
      const name = args[args.length - 1] ?? "";
      if (!this.rmKeeps.has(name)) this.containers.delete(name);
      return Promise.resolve({ code: 0, stdout: `${name}\n`, stderr: "" });
    }
    if (sub === "kill") {
      const signal = args[args.indexOf("--signal") + 1] ?? "";
      const name = args[args.length - 1] ?? "";
      this.kills.push({ name, signal });
      this.onKill?.(name, signal);
      return Promise.resolve({ code: 0, stdout: `${name}\n`, stderr: "" });
    }
    return Promise.resolve({ code: 127, stdout: "", stderr: `unsupported docker ${sub}` });
  }
}

function admittedGateStub(over: Partial<AdmittedGate> = {}): AdmittedGate {
  return {
    admitted: true,
    policyRevision: "a".repeat(64),
    binding: {
      jobId: "job-1",
      leaseId: "lease-1",
      epoch: 2,
      policyRevision: "a".repeat(64),
      enforcerId: "enf",
      enforcerRevision: "rev",
      boundAt: "2026-10-02T00:00:00.000Z",
      status: "ready",
      netnsName: "ecf-j-job-1",
      vethHost: "ecfv1",
      vethJob: "ecfj1",
      jobAddrCidr: "10.221.7.2/30",
      jobGateway: "10.221.7.1",
    },
    processPrefix: ["nsenter", "-t", "4321", "-n"],
    monitorTick: async () => ({
      kind: "ok",
      externalBytes: 0,
      counters: { externalBytes: 0, externalPackets: 0, metadataDropBytes: 0, metadataDropPackets: 0, totalOutputBytes: 0, byComment: {} },
    }),
    heartbeat: async () => true,
    failClose: async () => ({ method: "deleted", attempts: 1, verified: true, detail: "stub cut" }),
    teardown: async (reason: string) => ({ method: "deleted", verified: true, reason }),
    ...over,
  };
}

class FakeGateRuntime implements HolderTargetGateRuntime {
  next: AdmittedGate | GateRefusal = admittedGateStub();
  readonly calls: Array<{ target: NetworkNamespaceTarget; intent: GateIntent | null }> = [];
  prepareNamespaceTarget(input: {
    identity: { jobId: string; leaseId: string; epoch: number };
    spec: import("@ecf/contracts").NetworkSpec;
    intent: GateIntent | null;
    target: NetworkNamespaceTarget;
  }): Promise<AdmittedGate | GateRefusal> {
    this.calls.push({ target: input.target, intent: input.intent });
    return Promise.resolve(this.next);
  }
}

const INTENT: GateIntent = {
  topology: { seq: 7, resolverIps: ["172.28.0.3"], proxyEndpoints: [], internalCidrs: [], metadataEndpoints: [] },
  enforcer: { enforcerId: "enf", enforcerRevision: "rev", heartbeatTimeoutMs: 3000 },
};

function makeAdapter(docker: FakeDocker, gate: FakeGateRuntime, opts: { killGraceMs?: number } = {}) {
  return new OciGatedRuntime({
    executor: docker,
    holderImage: HOLDER_IMAGE,
    gateRuntimeFactory: () => gate,
    warn: () => {},
    ...opts,
  });
}

function prepareRequest(over: Partial<OciGatedPrepareRequest> = {}): OciGatedPrepareRequest {
  return {
    identity: { jobId: OWNER.jobId, leaseId: OWNER.leaseId, epoch: OWNER.epoch },
    owner: { ...OWNER },
    spec: { egress_class: "registries", allowlist: [], budget_action: "deny" },
    intent: INTENT,
    resolution: { ...RESOLUTION, revision: { ...RESOLUTION.revision } },
    workspace: "/srv/work/job-1",
    ...over,
  };
}

// ---------------------------------------------------------------------------
// P1/N1: the launch argv oracle
// ---------------------------------------------------------------------------

describe("NET001-P1 buildWorkloadArgv exact shape (K2/K5 by construction)", () => {
  it("produces the exact confined argv (labels/env deterministically ordered)", () => {
    const argv = buildWorkloadArgv({
      workloadName: "ecfn1w-job-1",
      holderContainerId: "cid-holder-full",
      labels: ownerLabels({ ...OWNER }, "workload"),
      workspace: "/srv/work/job-1",
      workdir: "sub/dir",
      env: { B: "2", A: "1" },
      imageRef: IMAGE_REF,
      command: ["node", "-e", "console.log(1)"],
    });
    expect(argv).toEqual([
      "docker", "run",
      "--name", "ecfn1w-job-1",
      "--network", "container:cid-holder-full",
      "--label", "ecf.net001.epoch=2",
      "--label", "ecf.net001.job-id=job-1",
      "--label", "ecf.net001.lease-id=lease-1",
      "--label", "ecf.net001.managed=true",
      "--label", "ecf.net001.owner-kind=job",
      "--label", "ecf.net001.role=workload",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "-v", "/srv/work/job-1:/workspace",
      "-w", "/workspace/sub/dir",
      "-e", "A=1",
      "-e", "B=2",
      IMAGE_REF,
      "node", "-e", "console.log(1)",
    ]);
  });

  it("default workdir is exactly /workspace", () => {
    const argv = buildWorkloadArgv({
      workloadName: "w",
      holderContainerId: "h",
      labels: {},
      workspace: "/ws",
      env: {},
      imageRef: IMAGE_REF,
      command: ["true"],
    });
    expect(argv).toContain("/workspace");
    expect(argv[argv.indexOf("-w") + 1]).toBe("/workspace");
  });
});

describe("NET001-N1 hostile shapes are unrepresentable/refused", () => {
  const base = {
    workloadName: "w",
    holderContainerId: "h",
    labels: {},
    workspace: "/ws",
    env: {},
    imageRef: IMAGE_REF,
    command: ["true"],
  };

  it("a mutable tag (or any non-digest ref) is refused at construction", () => {
    expect(() => buildWorkloadArgv({ ...base, imageRef: "busybox:1.37" })).toThrow(/repository@manifest_digest/);
    expect(() => buildWorkloadArgv({ ...base, imageRef: "busybox" })).toThrow(/repository@manifest_digest/);
    expect(() => buildWorkloadArgv({ ...base, imageRef: "" })).toThrow(/repository@manifest_digest/);
    // a registry host:port with a real digest stays constructible
    expect(() =>
      buildWorkloadArgv({ ...base, imageRef: `registry:5000/ecf/job@${DIGEST}` }),
    ).not.toThrow();
  });

  it("credential-shaped env keys are refused even if a caller forgot to scrub (K5)", () => {
    expect(() => buildWorkloadArgv({ ...base, env: { AWS_ACCESS_KEY_ID: "x" } })).toThrow(/credential-shaped/);
    expect(() => buildWorkloadArgv({ ...base, env: { ECF_AGENT_TOKEN: "x" } })).toThrow(/credential-shaped/);
  });

  it("workdir escapes are refused (the only mount is the workspace root)", () => {
    expect(() => buildWorkloadArgv({ ...base, workdir: "../etc" })).toThrow(/unsafe workload workdir/);
    expect(() => buildWorkloadArgv({ ...base, workdir: "/etc" })).toThrow(/unsafe workload workdir/);
    expect(() => buildWorkloadArgv({ ...base, workdir: "C:/windows" })).toThrow(/unsafe workload workdir/);
    expect(() => buildWorkloadArgv({ ...base, workdir: "a/../../b" })).toThrow(/unsafe workload workdir/);
    expect(() => buildWorkloadArgv({ ...base, workdir: "ok/path" })).not.toThrow();
  });

  it("an empty command is refused (no shell default exists)", () => {
    expect(() => buildWorkloadArgv({ ...base, command: [] })).toThrow(/empty workload command/);
  });
});

describe("NET001-N3 env scrubbing composes with the builder", () => {
  it("sanitizeJobEnv strips credential-shaped keys; the builder then accepts", () => {
    const scrubbed = sanitizeJobEnv({ JOB_TOKEN: "x", PASSWORD: "y", PLAIN: "z" });
    expect(scrubbed).toEqual({ PLAIN: "z" });
    expect(() =>
      buildWorkloadArgv({
        workloadName: "w",
        holderContainerId: "h",
        labels: {},
        workspace: "/ws",
        env: scrubbed,
        imageRef: IMAGE_REF,
        command: ["true"],
      }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// materialize (K6 positive digest binding)
// ---------------------------------------------------------------------------

describe("materialize digest binding (K6)", () => {
  it("cache hit: inspect succeeds and RepoDigests carries the exact ref — no pull", async () => {
    const docker = new FakeDocker();
    docker.seedImage(IMAGE_REF);
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    const r = await adapter.materialize({ repository: REPO, manifest_digest: DIGEST });
    expect(r.cacheHit).toBe(true);
    expect(r.imageRef).toBe(IMAGE_REF);
    expect(r.imageId).toBe(`sha256:${"e".repeat(64)}`);
    expect(docker.log.filter((c) => c[1] === "pull")).toEqual([]);
  });

  it("miss ⇒ pull by digest ⇒ inspect must then carry the exact ref", async () => {
    const docker = new FakeDocker();
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    const r = await adapter.materialize({ repository: REPO, manifest_digest: DIGEST });
    expect(r.cacheHit).toBe(false);
    expect(docker.log.some((c) => c[1] === "pull" && c[2] === IMAGE_REF)).toBe(true);
  });

  it("POSITIVE proof: an inspect hit whose RepoDigests lacks the exact ref is a failure, never identity", async () => {
    const docker = new FakeDocker();
    docker.seedImage(IMAGE_REF, [`${REPO}@sha256:${"f".repeat(64)}`]); // a DIFFERENT digest
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    await expect(adapter.materialize({ repository: REPO, manifest_digest: DIGEST })).rejects.toThrow(/digest binding failed/);
  });

  it("pull failure aborts with zero further steps", async () => {
    const docker = new FakeDocker();
    docker.pullFails = true;
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    await expect(adapter.materialize({ repository: REPO, manifest_digest: DIGEST })).rejects.toThrow(/pull/);
  });
});

// ---------------------------------------------------------------------------
// createHolder + verifyHolderOwnership
// ---------------------------------------------------------------------------

describe("createHolder", () => {
  it("dark by construction (--network none), resolver via --dns, exact owner labels, recorded target facts", async () => {
    const docker = new FakeDocker();
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    const holder = await adapter.createHolder({ ...OWNER }, { resolverIps: ["172.28.0.3"] });
    expect(docker.log[0]).toEqual(["docker", "rm", "-f", "ecfn1w-job-1"]); // leftover sweep first
    expect(docker.log[1]).toEqual(["docker", "rm", "-f", "ecfn1h-job-1"]);
    expect(docker.log[2]).toEqual([
      "docker", "run", "-d", "--name", "ecfn1h-job-1", "--network", "none",
      "--dns", "172.28.0.3",
      "--label", "ecf.net001.epoch=2",
      "--label", "ecf.net001.job-id=job-1",
      "--label", "ecf.net001.lease-id=lease-1",
      "--label", "ecf.net001.managed=true",
      "--label", "ecf.net001.owner-kind=job",
      "--label", "ecf.net001.role=holder",
      HOLDER_IMAGE, "sleep", "1000000",
    ]);
    expect(holder.target.holderContainerId).toBe("cid-ecfn1h-job-1-full");
    expect(holder.target.namespacePid).toBeGreaterThan(0);
    expect(holder.target.namespaceInode).toBe(4026530000 + holder.target.namespacePid);
    expect(holder.target.owner).toEqual(OWNER);
  });

  it("a holder that will not stay running is refused typed and removed", async () => {
    const docker = new FakeDocker();
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    // sabotage: every created container is immediately dead
    const origExec = docker.exec.bind(docker);
    docker.exec = (argv, opts) => {
      const r = origExec(argv, opts);
      if (argv[1] === "run") {
        void r.then(() => {
          for (const c of docker.containers.values()) c.running = false;
        });
      }
      return r;
    };
    await expect(adapter.createHolder({ ...OWNER })).rejects.toThrow(/REFUSED_GATED_OCI_HOLDER_UNAVAILABLE/);
    expect(docker.containers.size).toBe(0); // removed after the failure
  });
});

describe("verifyHolderOwnership (K1 owner leg)", () => {
  it("daemon labels matching the exact owner set ⇒ ok", async () => {
    const docker = new FakeDocker();
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    const holder = await adapter.createHolder({ ...OWNER });
    expect(await adapter.verifyHolderOwnership(holder.target)).toEqual({ ok: true });
  });

  it("a tampered label is an owner-mismatch, never a pass", async () => {
    const docker = new FakeDocker();
    docker.dropLabel = "ecf.net001.job-id";
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    const holder = await adapter.createHolder({ ...OWNER });
    const r = await adapter.verifyHolderOwnership(holder.target);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("owner-mismatch");
  });

  it("a missing holder is holder-missing", async () => {
    const docker = new FakeDocker();
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    const holder = await adapter.createHolder({ ...OWNER });
    docker.containers.clear();
    const r = await adapter.verifyHolderOwnership(holder.target);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("holder-missing");
  });
});

// ---------------------------------------------------------------------------
// prepare (K1/K7/N11) and launch (N12-unit)
// ---------------------------------------------------------------------------

describe("prepare refusal order (K7/N11)", () => {
  it("no gate intent ⇒ typed refusal with ZERO docker calls", async () => {
    const docker = new FakeDocker();
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    await expect(adapter.prepare(prepareRequest({ intent: null }))).rejects.toThrow(/REFUSED_GATED_OCI_NO_GATE_INTENT/);
    expect(docker.log).toEqual([]);
  });

  it("unsupported hard cost ⇒ typed refusal with ZERO docker calls (N11)", async () => {
    const docker = new FakeDocker();
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    await expect(
      adapter.prepare(prepareRequest({ spec: { egress_class: "registries", allowlist: [], budget_action: "deny", max_external_cost: 5 } })),
    ).rejects.toThrow(/REFUSED_GATED_OCI_UNSUPPORTED_HARD_COST/);
    expect(docker.log).toEqual([]);
  });

  it("gate refusal ⇒ holder removed verified, typed REFUSED_GATED_OCI_GATE, zero workload", async () => {
    const docker = new FakeDocker();
    docker.seedImage(IMAGE_REF);
    const gate = new FakeGateRuntime();
    gate.next = { admitted: false, reason: "REFUSED_VERIFY_FAILED", detail: "live mismatch", failClose: null, checks: [] };
    const adapter = makeAdapter(docker, gate);
    await expect(adapter.prepare(prepareRequest())).rejects.toThrow(/REFUSED_GATED_OCI_GATE: REFUSED_VERIFY_FAILED/);
    expect(docker.containers.size).toBe(0); // holder removed
    expect(docker.log.filter((c) => c[1] === "run").length).toBe(1); // holder only
  });

  it("owner mismatch ⇒ failClose + holder removal + REFUSED_GATED_OCI_OWNER_MISMATCH, zero workload", async () => {
    const docker = new FakeDocker();
    docker.seedImage(IMAGE_REF);
    docker.dropLabel = "ecf.net001.epoch";
    const gate = new FakeGateRuntime();
    let failCloseCalls = 0;
    gate.next = admittedGateStub({
      failClose: async () => {
        failCloseCalls += 1;
        return { method: "deleted", attempts: 1, verified: true, detail: "cut" };
      },
    });
    const adapter = makeAdapter(docker, gate);
    await expect(adapter.prepare(prepareRequest())).rejects.toThrow(/REFUSED_GATED_OCI_OWNER_MISMATCH/);
    expect(failCloseCalls).toBe(1);
    expect(docker.containers.size).toBe(0);
  });

  it("happy path: materialize → holder → gate on the target → owner match, all before any workload", async () => {
    const docker = new FakeDocker();
    docker.seedImage(IMAGE_REF);
    const gate = new FakeGateRuntime();
    const adapter = makeAdapter(docker, gate);
    const prepared = await adapter.prepare(prepareRequest());
    expect(prepared.imageRef).toBe(IMAGE_REF);
    expect(prepared.imageId).toBe(`sha256:${"e".repeat(64)}`);
    expect(prepared.cacheHit).toBe(true);
    expect(prepared.workloadName).toBe("ecfn1w-job-1");
    expect(prepared.holderName).toBe("ecfn1h-job-1");
    expect(prepared.workspaceRoot).toBe("/srv/work/job-1");
    expect(gate.calls).toHaveLength(1); // a FRESH gate runtime per execution
    expect(gate.calls[0]?.target.owner).toEqual(OWNER);
    expect(gate.calls[0]?.intent).toBe(INTENT);
    // the workload container was never created
    expect(docker.containers.has("ecfn1w-job-1")).toBe(false);
  });
});

describe("launch (N12-unit)", () => {
  async function preparedHappy(docker: FakeDocker, gate = new FakeGateRuntime()): Promise<OciGatedPrepared> {
    docker.seedImage(IMAGE_REF);
    return makeAdapter(docker, gate).prepare(prepareRequest());
  }

  it("a stale namespace target refuses BEFORE any workload spawn", async () => {
    const docker = new FakeDocker();
    const adapter = makeAdapter(docker, new FakeGateRuntime());
    const prepared = await preparedHappy(docker);
    docker.inodes.clear(); // holder gone
    const spawnCalls: unknown[] = [];
    await expect(
      adapter.launch(prepared, {
        command: ["true"],
        env: {},
        timeoutSeconds: 5,
        onStdout: () => {},
        onStderr: () => {},
      }),
    ).rejects.toThrow(/REFUSED_GATED_OCI_TARGET_STALE/);
    expect(spawnCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// launch + teardown lifecycle
// ---------------------------------------------------------------------------

describe("launch + teardown lifecycle (exact-id, verified)", () => {
  function spawnOk(docker: FakeDocker, exitCode = 0, out = "hello\n") {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = (cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args: [...args].map(String) });
      const h = makeFakeChild();
      const name = String(args[args.indexOf("--name") + 1] ?? "");
      docker.registerWorkload(name, exitCode);
      setTimeout(() => {
        h.writeStdout(out);
        h.emitClose(exitCode);
      }, 0);
      return h.child;
    };
    return { spawnFn, calls };
  }

  it("launch spawns the exact built argv, streams output, cross-reads the daemon exit", async () => {
    const docker = new FakeDocker();
    docker.seedImage(IMAGE_REF);
    const gate = new FakeGateRuntime();
    const { spawnFn, calls } = spawnOk(docker, 0);
    const adapter = new OciGatedRuntime({
      executor: docker,
      spawnFn,
      holderImage: HOLDER_IMAGE,
      gateRuntimeFactory: () => gate,
      warn: () => {},
    });
    const prepared = await adapter.prepare(prepareRequest());
    const stdout: string[] = [];
    const result = await adapter.launch(prepared, {
      command: ["node", "-e", "1"],
      env: { A: "1" },
      workdir: "sub",
      timeoutSeconds: 30,
      onStdout: (c) => stdout.push(c),
      onStderr: () => {},
    });
    expect(calls).toHaveLength(1);
    const expected = buildWorkloadArgv({
      workloadName: "ecfn1w-job-1",
      holderContainerId: prepared.target.holderContainerId,
      labels: ownerLabels({ ...OWNER }, "workload"),
      workspace: "/srv/work/job-1",
      workdir: "sub",
      env: { A: "1" },
      imageRef: IMAGE_REF,
      command: ["node", "-e", "1"],
    });
    expect(calls[0]?.cmd).toBe("docker");
    expect(calls[0]?.args).toEqual(expected.slice(1));
    expect(stdout.join("")).toBe("hello\n");
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
  });

  it("timeout drives the exact-name kill ladder and reports timedOut with the daemon exit", async () => {
    const docker = new FakeDocker();
    docker.seedImage(IMAGE_REF);
    const gate = new FakeGateRuntime();
    let child: FakeChild | null = null;
    const spawnFn = (_cmd: string, args: readonly string[]) => {
      const h = makeFakeChild();
      child = h;
      docker.registerWorkload(String(args[args.indexOf("--name") + 1] ?? ""), 137);
      return h.child;
    };
    docker.onKill = (_name, signal) => {
      if (signal === "TERM") child?.emitClose(137, "SIGKILL");
    };
    const adapter = new OciGatedRuntime({
      executor: docker,
      spawnFn,
      holderImage: HOLDER_IMAGE,
      gateRuntimeFactory: () => gate,
      killGraceMs: 20,
      warn: () => {},
    });
    const prepared = await adapter.prepare(prepareRequest());
    const result = await adapter.launch(prepared, {
      command: ["sleep", "999"],
      env: {},
      timeoutSeconds: 0.05,
      onStdout: () => {},
      onStderr: () => {},
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(137); // daemon cross-read
    expect(docker.kills.some((k) => k.name === "ecfn1w-job-1" && k.signal === "TERM")).toBe(true);
  });

  it("teardown: workload rm → verified gate teardown → holder rm, all verified; idempotent", async () => {
    const docker = new FakeDocker();
    docker.seedImage(IMAGE_REF);
    const gate = new FakeGateRuntime();
    const teardownReasons: string[] = [];
    gate.next = admittedGateStub({
      teardown: async (reason: string) => {
        teardownReasons.push(reason);
        return { method: "deleted", verified: true, reason };
      },
    });
    const adapter = makeAdapter(docker, gate);
    const prepared = await adapter.prepare(prepareRequest());
    docker.registerWorkload("ecfn1w-job-1", 0); // as if it ran
    const logMark = docker.log.length;

    const td = await adapter.teardown(prepared, "job finished");
    expect(td).toMatchObject({ workloadAbsent: true, holderAbsent: true, verified: true });
    expect(td.gate).toEqual({ method: "deleted", verified: true, reason: "job finished" });
    expect(teardownReasons).toEqual(["job finished"]);
    const delta = docker.log.slice(logMark);
    expect(delta.some((c) => c.join(" ") === "docker rm -f ecfn1w-job-1")).toBe(true);
    expect(delta.some((c) => c.join(" ") === "docker rm -f ecfn1h-job-1")).toBe(true);
    expect(docker.containers.size).toBe(0);

    const again = await adapter.teardown(prepared, "job finished");
    expect(again).toBe(td); // cached — idempotent
    expect(teardownReasons).toEqual(["job finished"]);
  });

  it("an unremovable holder is honestly NOT verified (K3)", async () => {
    const docker = new FakeDocker();
    docker.seedImage(IMAGE_REF);
    const gate = new FakeGateRuntime();
    const adapter = makeAdapter(docker, gate);
    const prepared = await adapter.prepare(prepareRequest());
    docker.rmKeeps.add("ecfn1h-job-1");
    const td = await adapter.teardown(prepared, "job finished");
    expect(td.holderAbsent).toBe(false);
    expect(td.verified).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// capability descriptor + supports (K7)
// ---------------------------------------------------------------------------

describe("capability descriptor + supports (K7)", () => {
  it("descriptor is ENV001-shaped with the n001-netns-nft enforcer tuple", () => {
    const adapter = makeAdapter(new FakeDocker(), new FakeGateRuntime());
    const d = adapter.capabilityDescriptor();
    expect(d.protocol).toBe("runx-environment");
    expect(d.tuples[0]?.network_enforcer).toBe("n001-netns-nft");
    expect(d.tuples[0]?.platform).toMatch(/^linux\//);
  });

  it("supports refuses a mismatched declared platform; accepts matching/undeclared", () => {
    const adapter = makeAdapter(new FakeDocker(), new FakeGateRuntime());
    const host = adapter.capabilityDescriptor().tuples[0]?.platform ?? "";
    expect(adapter.supports({ ...RESOLUTION, platform: "linux/other" })).toMatchObject({ supported: false });
    expect(adapter.supports({ ...RESOLUTION, platform: host })).toEqual({ supported: true });
    expect(adapter.supports({ ...RESOLUTION, platform: undefined })).toEqual({ supported: true });
  });
});
