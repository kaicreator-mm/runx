/**
 * T08 F-D01 regressions: ONE ExecutionSupervisor owns the shared execution
 * lifecycle (prepare → launch → monitor → verified-teardown → collection →
 * terminal) for BOTH lanes. The Job lane (legacy + revision-backed) and the
 * Environment lane accept a composed supervisor and route every covered
 * execution through it; watchdog handoff is a launch precondition
 * (fail-closed) and monitor violations abort fail-closed.
 */
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import type { RunResult } from "../src/runtime.ts";
import { ExecutionSupervisor, SupervisedExecutionFailure } from "../src/supervisor/index.ts";
import type { SupervisedExecutionPorts, SupervisedRunIo, SupervisedTeardownResult } from "../src/supervisor/index.ts";
import type {
  GatedOciSupportVerdict,
  OciGatedLaunchPolicy,
  OciGatedPrepareRequest,
  OciGatedPrepared,
  OciGatedTeardownResult,
} from "../src/oci-gated-runtime.ts";
import { JobRunner } from "../src/runner.ts";
import {
  FakeControlPlaneClient,
  MemStorage,
  OrderRuntime,
  makeAssignment,
  makeConfig,
} from "./helpers.ts";
import { EnvironmentRunner, ownerWorkspacePath } from "../src/environment-runner.ts";
import type { EnvironmentAgentTransport, EnvironmentOciRuntime } from "../src/environment-runner.ts";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  EnvironmentAgentCommand,
  EnvironmentAgentPollRequest,
  EnvironmentAgentResult,
  EnvironmentAgentResultAck,
} from "../../contracts/src/environment-command.ts";

function okResult(): RunResult {
  return { exitCode: 0, timedOut: false };
}

function ports(overrides: Partial<SupervisedExecutionPorts<{ step: string }, RunResult>> = {}): SupervisedExecutionPorts<{ step: string }, RunResult> {
  return {
    name: "unit:exec",
    prepare: async () => ({ step: "prepared" }),
    launch: async () => okResult(),
    teardown: async (): Promise<SupervisedTeardownResult> => ({ verified: true, describe: () => "method=deleted" }),
    terminal: async () => okResult(),
    ...overrides,
  };
}

describe("ExecutionSupervisor lifecycle ownership", () => {
  it("runs prepare → watchdog handoff+health → launch → verified teardown → collect → terminal in order", async () => {
    const events: string[] = [];
    const watchdog = {
      checkHealth: async () => {
        events.push("health");
      },
      handoff: async () => {
        events.push("handoff");
      },
      release: async () => {
        events.push("release");
      },
    };
    const supervisor = new ExecutionSupervisor({ watchdog, warn: () => {} });
    await supervisor.run(
      ports({
        watchdogBinding: () => ({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" }),
        launch: async () => {
          events.push("launch");
          return okResult();
        },
        teardown: async (): Promise<SupervisedTeardownResult> => {
          events.push("teardown");
          return { verified: true, describe: () => "method=deleted" };
        },
        collect: async () => {
          events.push("collect");
        },
        terminal: async () => {
          events.push("terminal");
          return okResult();
        },
      }),
    );
    // The second "health" is the shared monitor's immediate tick (watchdog
    // health is re-checked on every monitor cadence tick).
    expect(events).toEqual(["health", "handoff", "health", "launch", "teardown", "collect", "terminal", "release"]);
  });

  it("an unacked/unhealthy watchdog refuses the launch BEFORE any workload (fail-closed)", async () => {
    const events: string[] = [];
    const supervisor = new ExecutionSupervisor({
      watchdog: {
        checkHealth: async () => {
          throw new EcfError("internal", "GATE_WATCHDOG_UNHEALTHY: child process is gone");
        },
        handoff: async () => {
          events.push("handoff");
        },
        release: async () => {},
      },
      warn: () => {},
    });
    await expect(
      supervisor.run(
        ports({
          watchdogBinding: () => ({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" }),
          launch: async () => {
            events.push("launch");
            return okResult();
          },
        }),
      ),
    ).rejects.toBeInstanceOf(SupervisedExecutionFailure);
    expect(events).toEqual([]); // never launched
  });

  it("monitor tick failure aborts the launch fail-closed and reports the violation to terminal", async () => {
    let abortCause: unknown = null;
    let launchedResult: RunResult | null = null;
    const supervisor = new ExecutionSupervisor({ monitorIntervalMs: 10, warn: () => {} });
    const result = await supervisor.run(
      ports({
        monitor: () => ({
          tick: async () => {
            throw new Error("counter read exploded");
          },
        }),
        launch: async (_p, { signal }) => {
          await new Promise((r) => setTimeout(r, 30));
          abortCause = signal.reason ?? null;
          return { exitCode: null, timedOut: false, aborted: true };
        },
        terminal: async (_p, runResult, outcome) => {
          launchedResult = runResult;
          expect(outcome.monitorViolation).toContain("monitor error");
          expect(outcome.teardownVerified).toBe(true);
          return okResult();
        },
      }),
    );
    expect(result).toStrictEqual(okResult());
    expect((launchedResult as RunResult | null)?.aborted).toBe(true);
    expect((abortCause as Error | null)?.message).toContain("monitor error");
  });

  it("an ungated execution neither polls nor aborts on watchdog death (health checks only for bound/monitored work)", async () => {
    let healthChecks = 0;
    const supervisor = new ExecutionSupervisor({
      monitorIntervalMs: 10,
      watchdog: {
        checkHealth: async () => {
          healthChecks += 1;
          throw new Error("watchdog child is gone");
        },
        handoff: async () => {},
        release: async () => {},
      },
      warn: () => {},
    });
    const result = await supervisor.run(
      ports({
        // No monitor port, no watchdog binding: ungated work.
        launch: async () => {
          await new Promise((r) => setTimeout(r, 60));
          return okResult();
        },
      }),
    );
    expect(healthChecks).toBe(0); // ungated work never polls the watchdog
    expect(result.exitCode).toBe(0); // and never aborts on watchdog death
  });

  it("an unverified terminal teardown throws typed and still runs the safety-net teardown", async () => {
    let teardownCalls = 0;
    const supervisor = new ExecutionSupervisor({ warn: () => {} });
    let caught: unknown = null;
    try {
      await supervisor.run(
        ports({
          teardown: async (): Promise<SupervisedTeardownResult> => {
            teardownCalls += 1;
            return { verified: false, describe: () => "method=failed" };
          },
        }),
      );
    } catch (err) {
      caught = err;
    }
    const failure = caught as SupervisedExecutionFailure;
    expect(failure).toBeInstanceOf(SupervisedExecutionFailure);
    expect(failure.message).toContain("teardown not verified");
    expect(failure.teardownResult?.verified).toBe(false);
    expect(teardownCalls).toBe(2); // terminal attempt + safety net
  });

  it("a prepare-phase refusal never triggers a teardown (nothing was prepared)", async () => {
    let teardownCalls = 0;
    const supervisor = new ExecutionSupervisor({ warn: () => {} });
    await expect(
      supervisor.run(
        ports({
          prepare: async () => {
            throw new EcfError("validation", "REFUSED_PREPARE");
          },
          teardown: async (): Promise<SupervisedTeardownResult> => {
            teardownCalls += 1;
            return { verified: true, describe: () => "method=deleted" };
          },
        }),
      ),
    ).rejects.toBeInstanceOf(EcfError);
    expect(teardownCalls).toBe(0);
  });
});

/** Spy supervisor: records every execution routed through it. */
class RecordingSupervisor extends ExecutionSupervisor {
  readonly executions: string[] = [];
  override async run<Prepared, Out = void>(
    ports: SupervisedExecutionPorts<Prepared, Out>,
    io?: SupervisedRunIo,
  ): Promise<Out> {
    this.executions.push(ports.name);
    return super.run<Prepared, Out>(ports, io);
  }
}

describe("F-D01: both lanes route through ONE supervisor", () => {
  it("JobRunner (legacy lane) executes through the composed supervisor", async () => {
    const supervisor = new RecordingSupervisor({ warn: () => {} });
    const client = new FakeControlPlaneClient();
    const runner = new JobRunner(client, new OrderRuntime(5, 0), new MemStorage(), null, makeConfig(), {
      supervisor,
      warn: () => {},
    });
    await runner.execute(makeAssignment({ job_id: "job-sup" }));
    expect(supervisor.executions).toEqual(["job:job-sup"]);
    expect(client.phases).toEqual(["Preparing", "Running", "Collecting", "Completed"]);
  });

  it("EnvironmentRunner (execute) goes through the SAME supervisor instance as the Job lane", async () => {
    const supervisor = new RecordingSupervisor({ monitorIntervalMs: 60_000, warn: () => {} });
    const client = new FakeControlPlaneClient();
    const jobRunner = new JobRunner(client, new OrderRuntime(5, 0), new MemStorage(), null, makeConfig(), {
      supervisor,
      warn: () => {},
    });
    await jobRunner.execute(makeAssignment({ job_id: "job-both" }));

    const workspaceBase = await mkdtemp(path.join(tmpdir(), "ecf-sup-comp-"));
    try {
      const command: EnvironmentAgentCommand = {
        command_kind: "execute",
        command_id: "execute-inc-1",
        env_id: "env-node-1",
        generation: 1,
        owner_id: "owner-node-1",
        allocation: { kind: "fixed_pool", allocation_id: "alloc-node-1" },
        agent_incarnation_id: "inc-1",
        op_id: "op-execute",
        execution_id: "execution-run-1",
        required_capability: {
          protocol: "runx-environment",
          protocol_version: "1",
          workspace_contract_version: "1",
          checkpoint_contract_version: "0.4.0-chk001-r1",
          platform: "linux/amd64",
          network_enforcer: "n001-netns-nft",
          oci_runtime: "net001-gated-oci",
        },
        revision: {
          revision_id: "rev",
          repository: "registry.test/env",
          manifest_digest: `sha256:${"d".repeat(64)}`,
          platform: "linux/amd64",
          source: { kind: "prebuilt" },
        },
        network: { egress_class: "internal", allowlist: [], budget_action: "deny" },
        gate: {
          topology: { seq: 1, resolverIps: ["10.0.0.2"], proxyEndpoints: [], internalCidrs: [], metadataEndpoints: [] },
          enforcer: { enforcerId: "e", enforcerRevision: "r", heartbeatTimeoutMs: 3000 },
        },
        execution: { command: ["/bin/true"], timeout_seconds: 5, side_effects: "none", env: {}, workdir: null },
      } as unknown as EnvironmentAgentCommand;
      const oci = new MinimalEnvOci();
      const runner = new EnvironmentRunner({
        agentId: "agent-env",
        agentEpoch: 1,
        incarnationId: "inc-1",
        transport: new QueueTransport([command]),
        oci,
        storage: new MemStorage(),
        workspaceBase,
        pollIntervalMs: 60_000,
        supervisor,
        warn: () => {},
      });
      await mkdir(ownerWorkspacePath(workspaceBase, command), { recursive: true });
      await runner.runOnce();
      expect(supervisor.executions).toEqual(["job:job-both", "environment:env-node-1:execution-run-1"]);
      expect(oci.launched).toBe(true);
    } finally {
      await rm(workspaceBase, { recursive: true, force: true });
    }
  }, 15_000);
});

class MinimalEnvOci implements EnvironmentOciRuntime {
  launched = false;
  capabilityDescriptor() {
    return {
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: "1",
      tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft" }],
    } as ReturnType<EnvironmentOciRuntime["capabilityDescriptor"]>;
  }
  supports(): GatedOciSupportVerdict {
    return { supported: true };
  }
  async prepare(req: OciGatedPrepareRequest): Promise<OciGatedPrepared> {
    return {
      owner: req.owner,
      target: { holderContainerId: "h", namespacePid: 1, namespaceInode: 1, owner: req.owner },
      holderName: "h",
      workloadName: "w",
      workloadContainerId: "w",
      workspaceRoot: req.workspace,
      imageRef: "registry.test/env@sha256:" + "d".repeat(64),
      imageId: "sha256:img",
      cacheHit: false,
      gate: new MinimalGate() as unknown as OciGatedPrepared["gate"],
    };
  }
  async launch(_prepared: OciGatedPrepared, policy: OciGatedLaunchPolicy): Promise<RunResult> {
    this.launched = true;
    policy.onStdout("out");
    return okResult();
  }
  async teardown(): Promise<OciGatedTeardownResult> {
    return { workloadAbsent: true, holderAbsent: true, gate: { verified: true } as OciGatedTeardownResult["gate"], verified: true };
  }
}

class MinimalGate {
  monitorTick(): Promise<{ kind: "ok"; externalBytes: number }> {
    return Promise.resolve({ kind: "ok", externalBytes: 0 });
  }
}

class QueueTransport implements EnvironmentAgentTransport {
  private readonly queue: EnvironmentAgentCommand[];
  constructor(queue: EnvironmentAgentCommand[]) {
    this.queue = [...queue];
  }
  async poll(_request: EnvironmentAgentPollRequest): Promise<EnvironmentAgentCommand | null> {
    return this.queue.shift() ?? null;
  }
  async result(result: EnvironmentAgentResult): Promise<EnvironmentAgentResultAck> {
    return { ack: true, disposition: "accepted", reason: null };
  }
}
