/**
 * #538 bounded Service RUNNING proof retry on the node-agent gated runtime
 * evidence side. Unit seams cover the retry budget itself; the launch-path
 * regression proves the real spawn composition keeps making FRESH
 * Docker/namespace/gate observations (with backoff) until the proof
 * converges — instead of giving up after the old five-probe ~1s window —
 * and never publishes once the workload process has terminated.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  AdmittedGate,
  GateExecOptions,
  GateExecResult,
  GateExecutor,
  GatedWorkloadOwner,
} from "@ecf/network";
import {
  OciGatedRuntime,
  ownerLabels,
  retryV06ServiceRunning,
  type OciGatedPrepared,
} from "../src/oci-gated-runtime.ts";
import type { V06AgentRunningProof } from "../src/v06-service-running-evidence.ts";
import { makeFakeChild, type FakeChild } from "./helpers.ts";

const HOLDER_IMAGE = `registry.example/ecf/holder@sha256:${"d".repeat(64)}`;
const WORKLOAD_IMAGE = `registry.example/ecf/job@sha256:${"c".repeat(64)}`;
const OWNER = {
  kind: "environment", envId: "env-1", ownerId: "owner-1", generation: 2,
} as const;

interface FakeContainer {
  Id: string;
  labels: Record<string, string>;
  running: boolean;
  pid: number;
}

/** Scripted docker daemon through the GateExecutor seam. The observe probe
 * (`docker inspect --format {{json .}} <workload>`) sees Running:false until
 * `liveAfterProbes` fresh observations have been made, so a proof can only
 * converge by actually retrying observations. */
export class ProofDocker implements GateExecutor {
  readonly containers = new Map<string, FakeContainer>();
  readonly inodes = new Map<number, number>();
  readonly log: string[][] = [];
  liveAfterProbes = 0;
  private probes = 0;
  private pidSeq = 5000;

  seedHolder(id: string): void {
    const pid = ++this.pidSeq;
    this.containers.set(id, { Id: id, labels: ownerLabels(OWNER, "holder"), running: true, pid });
    this.inodes.set(pid, 4026531000);
  }

  exec(argv: readonly string[], _opts: GateExecOptions = {}): Promise<GateExecResult> {
    const call = argv.map(String);
    this.log.push(call);
    const [cmd, ...args] = call;
    if (cmd === "readlink") {
      const m = /^\/proc\/(\d+)\/ns\/net$/.exec(args[0] ?? "");
      const inode = m ? this.inodes.get(Number(m[1])) : undefined;
      return Promise.resolve(inode !== undefined
        ? { code: 0, stdout: `net:[${inode}]\n`, stderr: "" }
        : { code: 1, stdout: "", stderr: "no such file" });
    }
    if (cmd !== "docker") return Promise.resolve({ code: 127, stdout: "", stderr: `unsupported ${cmd}` });
    const sub = args[0];
    if (sub === "create") {
      const name = args[args.indexOf("--name") + 1] ?? "";
      const labels: Record<string, string> = {};
      for (let i = 0; i < args.length - 1; i++) {
        if (args[i] === "--label") {
          const [k, v] = (args[i + 1] ?? "").split("=", 2);
          if (k) labels[k] = v ?? "";
        }
      }
      const id = `cid-${name}`;
      const pid = ++this.pidSeq;
      this.containers.set(id, { Id: id, labels, running: true, pid });
      this.inodes.set(pid, 4026532000 + pid);
      return Promise.resolve({ code: 0, stdout: `${id}\n`, stderr: "" });
    }
    if (sub === "inspect") {
      const id = args.at(-1) ?? "";
      const c = this.containers.get(id);
      if (c == null) return Promise.resolve({ code: 1, stdout: "", stderr: `No such container: ${id}` });
      const doc = {
        Id: c.Id,
        State: { Pid: c.pid, Running: c.running, ExitCode: 0 },
        Config: { Labels: c.labels },
        HostConfig: { NetworkMode: "container:holder-1" },
      };
      // `--format {{json .}}` (the observe probe) prints one object; a plain
      // `docker inspect <id>` prints a one-element array.
      if (args.includes("--format")) {
        this.probes++;
        const running = this.probes > this.liveAfterProbes;
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ ...doc, State: { ...doc.State, Running: running } }),
          stderr: "",
        });
      }
      return Promise.resolve({ code: 0, stdout: JSON.stringify([doc]), stderr: "" });
    }
    return Promise.resolve({ code: 127, stdout: "", stderr: `unsupported docker ${sub}` });
  }
}

function gateStub(): AdmittedGate {
  return {
    admitted: true,
    policyRevision: "a".repeat(64),
    binding: {
      jobId: "env-1", leaseId: "lease-1", epoch: 3,
      policyRevision: "a".repeat(64), enforcerId: "enf", enforcerRevision: "rev",
      boundAt: "2026-10-20T00:00:00.000Z", status: "ready",
      netnsName: "ecf-env-1", vethHost: "ecfv1", vethJob: "ecfj1",
      jobAddrCidr: "10.221.1.2/30", jobGateway: "10.221.1.1",
    },
    processPrefix: [],
    monitorTick: async () => ({
      kind: "ok", externalBytes: 0,
      counters: { externalBytes: 0, externalPackets: 0, metadataDropBytes: 0, metadataDropPackets: 0, totalOutputBytes: 0, byComment: {} },
    }),
    heartbeat: async () => true,
    failClose: async () => ({ method: "deleted", attempts: 1, verified: true, detail: "stub" }),
    teardown: async (reason: string) => ({ method: "deleted", verified: true, reason }),
  };
}

export function preparedEnv(docker: ProofDocker): OciGatedPrepared {
  const holder = docker.containers.get("holder-1")!;
  return {
    owner: OWNER,
    target: {
      holderContainerId: "holder-1", namespacePid: holder.pid,
      namespaceInode: docker.inodes.get(holder.pid)!,
      owner: OWNER,
    },
    holderName: "ecfn1h-env-1",
    workloadName: "ecfn1w-env-1",
    workloadContainerId: null,
    workspaceRoot: "/srv/work/env-1",
    imageRef: WORKLOAD_IMAGE,
    imageId: `sha256:${"e".repeat(64)}`,
    cacheHit: true,
    gate: gateStub(),
  };
}

export function makeAdapter(docker: ProofDocker, spawnFn: unknown): OciGatedRuntime {
  return new OciGatedRuntime({
    executor: docker,
    holderImage: HOLDER_IMAGE,
    gateRuntimeFactory: () => { throw new Error("gate runtime not used by launch-path proof retry tests"); },
    warn: () => {},
    ...(spawnFn == null ? {} : { spawnFn: spawnFn as ConstructorParameters<typeof OciGatedRuntime>[0]["spawnFn"] }),
  });
}

/** A spawned `docker start -a` child that emits "spawn" (like a real
 * ChildProcess once listeners attach) and stays alive until the test ends it. */
export function spawnStaysAlive(): { spawnFn: unknown; child: FakeChild } {
  const h = makeFakeChild();
  const spawnFn = (_cmd: string, _args: readonly string[]) => {
    queueMicrotask(() => (h.child as unknown as { emit(name: string): boolean }).emit("spawn"));
    return h.child;
  };
  return { spawnFn, child: h };
}

describe("#538 retryV06ServiceRunning bounded proof budget", () => {
  const proof: V06AgentRunningProof = {
    service_id: "svc-one", env_id: "env-one", execution_id: "exec-one",
    owner_id: "owner-one", generation: 1, lease_id: "lease-one", epoch: 1,
    agent_incarnation_id: "inc-one", workload_container_id: "container-one",
    enforcer_id: "gate-one", checked_at: "2026-10-20T00:00:00Z",
    live_container_and_gate_verified: true,
  };

  it("keeps observing past the previous five-probe window and publishes only a fresh proof", async () => {
    const observe = vi.fn()
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce(proof);
    const publish = vi.fn(async () => {});
    const sleep = vi.fn(async () => {});
    expect(await retryV06ServiceRunning({
      observe, publish, shouldContinue: () => true, sleep,
    })).toBe(true);
    expect(observe).toHaveBeenCalledTimes(7);
    expect(publish).toHaveBeenCalledExactlyOnceWith(proof);
    expect(sleep).toHaveBeenCalledTimes(6);
  });

  it("retries a CP denial / transport failure with a newly observed proof, never a cached one", async () => {
    const observe = vi.fn(async () => ({ ...proof, checked_at: new Date().toISOString() }));
    const publish = vi.fn(async (_p: V06AgentRunningProof): Promise<void> => {})
      .mockRejectedValueOnce(new Error("Service proof was not admitted"))
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce(undefined);
    expect(await retryV06ServiceRunning({
      observe, publish, shouldContinue: () => true, sleep: async () => {},
    })).toBe(true);
    expect(publish).toHaveBeenCalledTimes(3);
    expect(observe).toHaveBeenCalledTimes(3);
    const calls = publish.mock.calls;
    expect(calls[2]?.[0]).not.toBe(calls[0]?.[0]);
  });

  it("never publishes after caller liveness ends and does not retry forever", async () => {
    let alive = true;
    const observe = vi.fn(async () => null);
    const publish = vi.fn(async () => {});
    const sleep = vi.fn(async () => { alive = false; });
    expect(await retryV06ServiceRunning({
      observe, publish, shouldContinue: () => alive, sleep,
    })).toBe(false);
    expect(observe).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();

    const boundedObserve = vi.fn(async () => null);
    expect(await retryV06ServiceRunning({
      observe: boundedObserve, publish, shouldContinue: () => true, sleep: async () => {},
    })).toBe(false);
    expect(boundedObserve).toHaveBeenCalledTimes(30);
    expect(publish).not.toHaveBeenCalled();
  });

  it("does not publish when liveness is lost during the Docker/gate observation", async () => {
    let alive = true;
    const publish = vi.fn(async () => {});
    const observe = vi.fn(async () => { alive = false; return proof; });
    expect(await retryV06ServiceRunning({
      observe, publish, shouldContinue: () => alive, sleep: async () => {},
    })).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe("#538 bounded Service RUNNING proof retry (gated runtime launch path)", () => {
  it("keeps making fresh Docker/gate observations with backoff until the proof converges", async () => {
    vi.useFakeTimers();
    try {
      const docker = new ProofDocker();
      docker.seedHolder("holder-1");
      // Convergence needs a 7th fresh observation: beyond the old five-probe
      // window, which silently gave up (~1s) and never published.
      docker.liveAfterProbes = 6;
      const { spawnFn, child } = spawnStaysAlive();
      const adapter = makeAdapter(docker, spawnFn);
      const prepared = preparedEnv(docker);
      const published: V06AgentRunningProof[] = [];
      const launch = adapter.launch(prepared, {
        command: ["sleep", "999"], env: {}, timeoutSeconds: 120,
        onStdout: () => {}, onStderr: () => {},
        v06ServiceRunning: {
          service_id: "svc-1", execution_id: "exec-1", lease_id: "lease-1",
          epoch: 3, agent_incarnation_id: "inc-1",
          publishVerified: async (proof) => { published.push(proof); },
        },
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(published).toHaveLength(1);
      expect(published[0]).toMatchObject({
        service_id: "svc-1", env_id: "env-1", execution_id: "exec-1",
        owner_id: "owner-1", generation: 2, lease_id: "lease-1", epoch: 3,
        agent_incarnation_id: "inc-1",
        workload_container_id: prepared.workloadContainerId,
        live_container_and_gate_verified: true,
      });
      child.emitClose(0);
      expect(await launch).toMatchObject({ exitCode: 0, timedOut: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never publishes a proof once the workload process has terminated", async () => {
    vi.useFakeTimers();
    try {
      const docker = new ProofDocker();
      docker.seedHolder("holder-1");
      // The container would look live to any observation, but the attached
      // workload process exits: liveness ends, so publication must never run.
      docker.liveAfterProbes = 1;
      const { spawnFn, child } = spawnStaysAlive();
      const adapter = makeAdapter(docker, spawnFn);
      const prepared = preparedEnv(docker);
      const published: V06AgentRunningProof[] = [];
      const launch = adapter.launch(prepared, {
        command: ["sleep", "999"], env: {}, timeoutSeconds: 120,
        onStdout: () => {}, onStderr: () => {},
        v06ServiceRunning: {
          service_id: "svc-1", execution_id: "exec-1", lease_id: "lease-1",
          epoch: 3, agent_incarnation_id: "inc-1",
          publishVerified: async (proof) => { published.push(proof); },
        },
      });
      setTimeout(() => child.emitClose(0), 50);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(published).toHaveLength(0);
      expect(await launch).toMatchObject({ exitCode: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
});
