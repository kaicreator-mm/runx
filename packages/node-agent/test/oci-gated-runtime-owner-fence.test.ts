import { describe, expect, it } from "vitest";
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
  type OciGatedPrepared,
} from "../src/oci-gated-runtime.ts";

const HOLDER_IMAGE = `registry.example/ecf/holder@sha256:${"d".repeat(64)}`;
const WORKLOAD_IMAGE = `registry.example/ecf/job@sha256:${"c".repeat(64)}`;

interface FakeContainer {
  id: string;
  name: string;
  labels: Record<string, string>;
}

class FenceDocker implements GateExecutor {
  readonly containers = new Map<string, FakeContainer>();
  readonly log: string[][] = [];

  add(id: string, name: string, labels: Record<string, string>): void {
    this.containers.set(id, { id, name, labels: { ...labels } });
  }

  exec(argv: readonly string[], _opts: GateExecOptions = {}): Promise<GateExecResult> {
    const call = argv.map(String);
    this.log.push(call);
    if (call[0] !== "docker") {
      return Promise.resolve({ code: 127, stdout: "", stderr: "unsupported command" });
    }

    if (call[1] === "inspect") {
      const id = call.at(-1) ?? "";
      const c = this.containers.get(id);
      if (!c) return Promise.resolve({ code: 1, stdout: "", stderr: "No such container" });
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify([
          {
            Id: c.id,
            Config: { Labels: c.labels },
            State: { Running: true, Pid: 1234, ExitCode: 0 },
          },
        ]),
        stderr: "",
      });
    }

    if (call[1] === "rm") {
      const id = call.at(-1) ?? "";
      this.containers.delete(id);
      return Promise.resolve({ code: 0, stdout: `${id}\n`, stderr: "" });
    }

    return Promise.resolve({ code: 127, stdout: "", stderr: `unsupported docker ${call[1] ?? ""}` });
  }
}

function gateStub(): AdmittedGate {
  return {
    admitted: true,
    policyRevision: "a".repeat(64),
    binding: {
      jobId: "env-fence-projection",
      leaseId: "env-fence-projection",
      epoch: 1,
      policyRevision: "a".repeat(64),
      enforcerId: "enf",
      enforcerRevision: "rev",
      boundAt: "2026-10-03T00:00:00.000Z",
      status: "ready",
      netnsName: "ecf-env-fence",
      vethHost: "ecfv1",
      vethJob: "ecfj1",
      jobAddrCidr: "10.221.1.2/30",
      jobGateway: "10.221.1.1",
    },
    processPrefix: [],
    monitorTick: async () => ({
      kind: "ok",
      externalBytes: 0,
      counters: {
        externalBytes: 0,
        externalPackets: 0,
        metadataDropBytes: 0,
        metadataDropPackets: 0,
        totalOutputBytes: 0,
        byComment: {},
      },
    }),
    heartbeat: async () => true,
    failClose: async () => ({ method: "deleted", attempts: 1, verified: true, detail: "stub" }),
    teardown: async (reason: string) => ({ method: "deleted", verified: true, reason }),
  };
}

function prepared(
  owner: GatedWorkloadOwner,
  holderId: string,
  workloadId: string,
): OciGatedPrepared {
  return {
    owner,
    target: {
      holderContainerId: holderId,
      namespacePid: 1234,
      namespaceInode: 4026533000,
      owner,
    },
    holderName: "ecfn1h-env-1",
    workloadName: "ecfn1w-env-1",
    workloadContainerId: workloadId,
    workspaceRoot: "/tmp/ecf-env-fence",
    imageRef: WORKLOAD_IMAGE,
    imageId: `sha256:${"e".repeat(64)}`,
    cacheHit: true,
    gate: gateStub(),
  };
}

function adapter(docker: FenceDocker): OciGatedRuntime {
  return new OciGatedRuntime({
    executor: docker,
    holderImage: HOLDER_IMAGE,
    gateRuntimeFactory: () => ({
      prepareNamespaceTarget: async () => {
        throw new Error("not used by owner-fence teardown tests");
      },
    }),
    warn: () => {},
  });
}

describe("NET001 R1 environment owner_id + generation fence", () => {
  it("old generation teardown removes only old immutable IDs and leaves same-name successor untouched", async () => {
    const docker = new FenceDocker();
    const oldOwner = {
      kind: "environment",
      envId: "env-1",
      ownerId: "owner-1",
      generation: 1,
    } as const;
    const newOwner = { ...oldOwner, generation: 2 } as const;
    const old = prepared(oldOwner, "holder-old", "workload-old");

    docker.add("holder-old", old.holderName, ownerLabels(oldOwner, "holder"));
    docker.add("workload-old", old.workloadName, ownerLabels(oldOwner, "workload"));

    const first = await adapter(docker).teardown(old, "old environment generation complete");
    expect(first.verified).toBe(true);
    expect(docker.containers.has("holder-old")).toBe(false);
    expect(docker.containers.has("workload-old")).toBe(false);

    const successor = prepared(newOwner, "holder-new", "workload-new");
    docker.add("holder-new", successor.holderName, ownerLabels(newOwner, "holder"));
    docker.add("workload-new", successor.workloadName, ownerLabels(newOwner, "workload"));
    const beforeReplay = docker.log.length;

    const replay = await adapter(docker).teardown(old, "late old-generation replay");
    expect(replay.verified).toBe(true);
    expect(docker.containers.get("holder-new")?.labels["ecf.net001.owner-id"]).toBe("owner-1");
    expect(docker.containers.get("holder-new")?.labels["ecf.net001.generation"]).toBe("2");
    expect(docker.containers.get("workload-new")?.labels["ecf.net001.generation"]).toBe("2");
    expect(docker.log.slice(beforeReplay).some((c) => c.includes("holder-new") || c.includes("workload-new"))).toBe(false);
  });

  it("generation mismatch on the old immutable ID refuses before any destructive action", async () => {
    const docker = new FenceDocker();
    const oldOwner = {
      kind: "environment",
      envId: "env-1",
      ownerId: "owner-1",
      generation: 1,
    } as const;
    const newOwner = { ...oldOwner, generation: 2 } as const;
    const old = prepared(oldOwner, "holder-reused-id", "workload-reused-id");

    docker.add("holder-reused-id", old.holderName, ownerLabels(newOwner, "holder"));
    docker.add("workload-reused-id", old.workloadName, ownerLabels(newOwner, "workload"));

    await expect(adapter(docker).teardown(old, "stale generation")).rejects.toThrow(
      /REFUSED_GATED_OCI_OWNER_MISMATCH/,
    );
    expect(docker.log.filter((c) => c[1] === "rm")).toEqual([]);
    expect(docker.containers.has("holder-reused-id")).toBe(true);
    expect(docker.containers.has("workload-reused-id")).toBe(true);
  });
});
