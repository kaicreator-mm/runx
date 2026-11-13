/**
 * AgentLoop tests — fake timers, fake client, fake runner, injected reaper
 * clock/exitFn. No real processes, no real network.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { AgentLoop } from "../src/agent.ts";
import { LocalReaper } from "../src/reaper.ts";
import {
  FakeControlPlaneClient,
  FakeRunner,
  makeAssignment,
  makeConfig,
  makeResponse,
} from "./helpers.ts";
import type { AgentConfig } from "../src/config.ts";
import type { HeartbeatResponse } from "@ecf/contracts";

const RESOURCES = { cpu_free: 4, memory_free_gib: 8, disk_free_gib: 20 };

interface Rig {
  client: FakeControlPlaneClient;
  runner: FakeRunner;
  reaper: LocalReaper;
  loop: AgentLoop;
  exitFn: Mock<(code: number) => void>;
  config: AgentConfig;
}

function makeRig(configOverrides: Partial<AgentConfig> = {}, runnerAutoComplete = true,
  ociRuntimeProtocol?: "rt003_dockerfile_oci_v1"): Rig {
  const client = new FakeControlPlaneClient();
  const runner = new FakeRunner();
  runner.autoComplete = runnerAutoComplete;
  const exitFn = vi.fn<(code: number) => void>();
  const reaper = new LocalReaper({
    missedHeartbeatLimit: 6,
    clock: { now: () => Date.now() },
    exitFn,
    warn: () => {},
    // Keep the reaper's own interval out of the way; loop tests drive beats.
    setIntervalFn: () => 0 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => {},
  });
  const config = makeConfig({
    heartbeat_interval_seconds: 5,
    heartbeat_jitter_seconds: 1,
    ...configOverrides,
  });
  const loop = new AgentLoop(client, runner, reaper, config, {
    random: () => 0, // deterministic jitter = 0
    exitFn,
    resources: () => RESOURCES,
    warn: () => {},
    ...(ociRuntimeProtocol ? { ociRuntimeProtocol } : {}),
  });
  return { client, runner, reaper, loop, exitFn, config };
}

/** Let detached async work (dispatch/release) settle under fake timers. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("AgentLoop heartbeat cadence", () => {
  it("CJ1 does not advertise OCI protocol on legacy Agent, and explicitly capable Agent does", async () => {
    const old = makeRig();
    await old.loop.start();
    expect(old.client.heartbeats[0]?.oci_runtime_protocol).toBeUndefined();
    await old.loop.stop();

    const qualified = makeRig({}, true, "rt003_dockerfile_oci_v1");
    await qualified.loop.start();
    expect(qualified.client.heartbeats[0]?.oci_runtime_protocol).toBe("rt003_dockerfile_oci_v1");
    await qualified.loop.stop();
  });


  it("beats immediately, then on interval+jitter, with booting→idle states", async () => {
    const { client, loop } = makeRig();
    await loop.start();
    expect(client.heartbeats).toHaveLength(1);
    expect(client.heartbeats[0]?.state).toBe("booting"); // not yet acked
    expect(client.heartbeats[0]?.resources).toEqual(RESOURCES);
    expect(client.heartbeats[0]?.epoch).toBe(1);
    expect(client.heartbeats[0]?.agent_id).toBe("agent-1");

    await vi.advanceTimersByTimeAsync(5000); // interval 5s + jitter 0
    expect(client.heartbeats).toHaveLength(2);
    expect(client.heartbeats[1]?.state).toBe("idle"); // acked → idle

    await vi.advanceTimersByTimeAsync(4999);
    expect(client.heartbeats).toHaveLength(2); // not before the next beat
    await vi.advanceTimersByTimeAsync(1);
    expect(client.heartbeats).toHaveLength(3);
    await loop.stop();
  });

  it("reports busy + running_job_id while a job runs, then idle with idle_since", async () => {
    const { client, runner, loop } = makeRig({}, false);
    client.script.push(makeResponse({ assignment: makeAssignment({ job_id: "job-x" }) }));
    await loop.start();
    await flush();
    expect(runner.received.map((a) => a.job_id)).toEqual(["job-x"]);
    expect(runner.busy).toBe(true);

    await vi.advanceTimersByTimeAsync(5000);
    const busyBeat = client.heartbeats.at(-1);
    expect(busyBeat?.state).toBe("busy");
    expect(busyBeat?.running_job_id).toBe("job-x");
    expect(busyBeat?.idle_since ?? null).toBeNull();

    runner.finishNext(); // job completes
    await vi.advanceTimersByTimeAsync(5000);
    const idleBeat = client.heartbeats.at(-1);
    expect(idleBeat?.state).toBe("idle");
    expect(idleBeat?.running_job_id ?? null).toBeNull();
    expect(typeof idleBeat?.idle_since).toBe("string");
    await loop.stop();
  });

  it("counts heartbeat transport failures toward the missed limit (§17.4)", async () => {
    const { client, loop, reaper, exitFn } = makeRig();
    client.heartbeatFailures = 3;
    await loop.start(); // beat 1 fails
    await vi.advanceTimersByTimeAsync(5000); // beat 2 fails
    await vi.advanceTimersByTimeAsync(5000); // beat 3 fails
    expect(reaper.missedHeartbeats).toBe(3);
    expect(exitFn).not.toHaveBeenCalled(); // under the limit of 6
    await vi.advanceTimersByTimeAsync(5000); // beat 4 succeeds
    expect(reaper.missedHeartbeats).toBe(0);
    await loop.stop();
  });

  it("epoch_ok=false → reaper trips (exit 3) and the loop stops (§17.3)", async () => {
    const { client, loop, exitFn } = makeRig();
    client.script.push(makeResponse({ epoch_ok: false }));
    await loop.start();
    expect(exitFn).toHaveBeenCalledWith(3);
    const beats = client.heartbeats.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.heartbeats).toHaveLength(beats); // no beats after fencing
  });
});

describe("AgentLoop assignments & single concurrency", () => {
  it("executes an assignment exactly once", async () => {
    const { client, runner, loop } = makeRig();
    client.script.push(makeResponse({ assignment: makeAssignment({ job_id: "job-once" }) }));
    await loop.start();
    await vi.advanceTimersByTimeAsync(15_000); // three more (empty) beats
    expect(runner.received).toHaveLength(1);
    expect(runner.received[0]?.job_id).toBe("job-once");
    await loop.stop();
  });

  it("hands a second assignment while busy to the runner (queues there, §14)", async () => {
    const { client, runner, loop } = makeRig({}, false); // jobs don't auto-finish
    client.script.push(
      makeResponse({ assignment: makeAssignment({ assignment_id: "a1", job_id: "job-1" }) }),
      makeResponse({ assignment: makeAssignment({ assignment_id: "a2", job_id: "job-2" }) }),
    );
    await loop.start();
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(runner.received.map((a) => a.job_id)).toEqual(["job-1", "job-2"]);
    expect(runner.busy).toBe(true); // still running job-1; job-2 waits in the runner
    await loop.stop();
  });

  it("refuses assignments with a stale epoch (§17.3)", async () => {
    const { client, runner, loop } = makeRig({ epoch: 7 });
    client.script.push(makeResponse({ assignment: makeAssignment({ epoch: 5, job_id: "job-old" }) }));
    await loop.start();
    await flush();
    expect(runner.received).toHaveLength(0);
    await loop.stop();
  });
});

describe("AgentLoop directives", () => {
  it("drain → finish current job, refuse new assignments, state=draining", async () => {
    const { client, runner, loop } = makeRig({}, false);
    client.script.push(
      makeResponse({ assignment: makeAssignment({ job_id: "job-run" }) }),
      makeResponse({ assignment: makeAssignment({ assignment_id: "a2", job_id: "job-refused" }), directives: ["drain"] }),
    );
    await loop.start();
    await flush(); // job-run dispatched, runner stays busy
    expect(runner.received.map((a) => a.job_id)).toEqual(["job-run"]);
    await vi.advanceTimersByTimeAsync(5000); // beat 2's RESPONSE carries drain + a new assignment
    await flush();
    expect(runner.received.map((a) => a.job_id)).toEqual(["job-run"]); // second refused
    expect(client.heartbeats.at(-1)?.state).toBe("busy"); // drain only known from this response
    runner.finishNext(); // drain lets the current job finish
    await vi.advanceTimersByTimeAsync(5000); // beat 3 now reports draining
    expect(client.heartbeats.at(-1)?.state).toBe("draining");
    expect(client.heartbeats.at(-1)?.running_job_id ?? null).toBeNull();
    await loop.stop();
  });

  it("release → stopping heartbeat, loop stopped, exitFn(0)", async () => {
    const { client, runner, loop, exitFn } = makeRig({}, false);
    client.script.push(
      makeResponse({ assignment: makeAssignment({ job_id: "job-doomed" }) }),
      makeResponse({ directives: ["release"] }),
    );
    await loop.start();
    await flush();
    await vi.advanceTimersByTimeAsync(5000); // beat 2 carries "release"
    await flush();
    expect(runner.aborts.length).toBeGreaterThan(0); // running job aborted on release
    expect(exitFn).toHaveBeenCalledWith(0);
    expect(client.heartbeats.at(-1)?.state).toBe("stopping");
    const beats = client.heartbeats.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.heartbeats).toHaveLength(beats); // loop stopped
  });

  it("CJ1 release waits for asynchronous OCI teardown before exit and final heartbeat", async () => {
    const { client, runner, loop, exitFn } = makeRig({}, false);
    let finishTeardown!: () => void;
    const teardownGate = new Promise<void>((resolve) => { finishTeardown = resolve; });
    runner.abortAndDrain = async (reason) => {
      runner.abortCurrent(reason);
      await teardownGate;
    };
    client.script.push(
      makeResponse({ assignment: makeAssignment({ job_id: "cancelled-oci" }) }),
      makeResponse({ directives: ["release"] }),
    );
    await loop.start();
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(runner.aborts).toHaveLength(1);
    expect(exitFn).not.toHaveBeenCalled();
    expect(client.heartbeats.at(-1)?.state).not.toBe("stopping");
    finishTeardown();
    await flush();
    expect(exitFn).toHaveBeenCalledWith(0);
    expect(client.heartbeats.at(-1)?.state).toBe("stopping");
  });

  it("CJ1 unverified cleanup refuses successful release/exit", async () => {
    const { client, runner, loop, exitFn } = makeRig({}, false);
    runner.abortAndDrain = async (reason) => {
      runner.abortCurrent(reason);
      throw new Error("REFUSED_AGENT_RELEASE_UNVERIFIED_TEARDOWN");
    };
    client.script.push(
      makeResponse({ assignment: makeAssignment({ job_id: "cancelled-unsafe" }) }),
      makeResponse({ directives: ["release"] }),
    );
    await loop.start();
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(runner.aborts).toHaveLength(1);
    expect(exitFn).not.toHaveBeenCalled();
    expect(client.heartbeats.at(-1)?.state).not.toBe("stopping");
  });

  it("shutdown behaves like release (cleanup + exit 0)", async () => {
    const { client, loop, exitFn } = makeRig();
    client.script.push(makeResponse({ directives: ["shutdown"] }));
    await loop.start();
    await flush();
    expect(exitFn).toHaveBeenCalledWith(0);
    expect(client.heartbeats.at(-1)?.state).toBe("stopping");
  });
});

describe("AgentLoop stop()", () => {
  it("CJ1 shutdown rejects an assignment from a heartbeat finishing after SIGTERM", async () => {
    const { client, runner, loop } = makeRig();
    const realHeartbeat = client.heartbeat.bind(client);
    let deliver!: (res: HeartbeatResponse) => void;
    const held = new Promise<HeartbeatResponse>((resolve) => { deliver = resolve; });
    client.heartbeat = async (req) => req.state === "booting"
      ? held
      : realHeartbeat(req);
    const starting = loop.start();
    await Promise.resolve();
    await loop.stop();
    deliver(makeResponse({ assignment: makeAssignment({ job_id: "late-assignment" }) }));
    await starting;
    expect(runner.received).toHaveLength(0);
  });

  it("CJ1 SIGTERM graceful stop waits for OCI teardown before reporting stopped", async () => {
    const { client, runner, loop } = makeRig({}, false);
    let finishTeardown!: () => void;
    const teardownGate = new Promise<void>((resolve) => { finishTeardown = resolve; });
    runner.abortAndDrain = async (reason) => {
      runner.abortCurrent(reason);
      await teardownGate;
    };
    client.script.push(makeResponse({ assignment: makeAssignment({ job_id: "signal-oci" }) }));
    await loop.start();
    await flush();
    let done = false;
    const stopping = loop.stop().then(() => { done = true; });
    await flush();
    expect(runner.aborts).toHaveLength(1);
    expect(done).toBe(false);
    expect(client.heartbeats.at(-1)?.state).not.toBe("stopping");
    finishTeardown();
    await stopping;
    expect(done).toBe(true);
    expect(client.heartbeats.at(-1)?.state).toBe("stopping");
  });

  it("CJ1 SIGTERM cleanup failure rejects stop rather than claiming success", async () => {
    const { client, runner, loop } = makeRig({}, false);
    runner.abortAndDrain = async (reason) => {
      runner.abortCurrent(reason);
      throw new Error("REFUSED_AGENT_RELEASE_UNVERIFIED_TEARDOWN");
    };
    client.script.push(makeResponse({ assignment: makeAssignment({ job_id: "signal-unsafe" }) }));
    await loop.start();
    await flush();
    await expect(loop.stop()).rejects.toThrow("REFUSED_AGENT_RELEASE_UNVERIFIED_TEARDOWN");
    expect(client.heartbeats.at(-1)?.state).not.toBe("stopping");
  });


  it("sends a final stopping heartbeat and cancels timers", async () => {
    const { client, loop } = makeRig();
    await loop.start();
    await loop.stop();
    expect(client.heartbeats.at(-1)?.state).toBe("stopping");
    const beats = client.heartbeats.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.heartbeats).toHaveLength(beats);
  });

  it("final heartbeat failure does not throw", async () => {
    const { client, loop } = makeRig();
    await loop.start();
    client.heartbeatFailures = 1;
    await expect(loop.stop()).resolves.toBeUndefined();
  });
});

// Type-level guard: scripted responses must satisfy the contract schema shape.
const _scriptShape: HeartbeatResponse = makeResponse({ directives: ["drain"] });
void _scriptShape;

// ---------------------------------------------------------------------------
// M05 SUPPORT-M05-SSH: worker SSH host-key heartbeat reporting
// ---------------------------------------------------------------------------

describe("AgentLoop worker SSH host-key reporting (M05)", () => {
  function makeEd25519PublicKeyLine(seed: number): string {
    const point = Buffer.alloc(32, seed);
    const blob = Buffer.concat([
      Buffer.from([0, 0, 0, 11]),
      Buffer.from("ssh-ed25519", "utf8"),
      Buffer.from([0, 0, 0, 32]),
      point,
    ]);
    return `ssh-ed25519 ${blob.toString("base64")}`;
  }
  const KEY = makeEd25519PublicKeyLine(0x31);

  function makeRigWithHostKey(reader: { read(): Promise<string | null> }): Rig {
    const client = new FakeControlPlaneClient();
    const runner = new FakeRunner();
    runner.autoComplete = true;
    const exitFn = vi.fn<(code: number) => void>();
    const reaper = new LocalReaper({
      missedHeartbeatLimit: 6,
      clock: { now: () => Date.now() },
      exitFn,
      warn: () => {},
      setIntervalFn: () => 0 as unknown as ReturnType<typeof setInterval>,
      clearIntervalFn: () => {},
    });
    const config = makeConfig({
      heartbeat_interval_seconds: 5,
      heartbeat_jitter_seconds: 1,
    });
    const loop = new AgentLoop(client, runner, reaper, config, {
      random: () => 0,
      exitFn,
      resources: () => RESOURCES,
      warn: () => {},
      sshHostKey: reader,
    });
    return { client, runner, reaper, loop, exitFn, config };
  }

  it("reports the runtime public host key on every heartbeat", async () => {
    let reads = 0;
    const rig = makeRigWithHostKey({ read: async () => { reads += 1; return KEY; } });
    await rig.loop.start();
    expect(rig.client.heartbeats[0]?.worker_ssh_host_key).toBe(KEY);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rig.client.heartbeats[1]?.worker_ssh_host_key).toBe(KEY);
    expect(reads).toBeGreaterThanOrEqual(2); // fresh read per beat
    await rig.loop.stop();
    expect(rig.client.heartbeats.at(-1)?.worker_ssh_host_key).toBe(KEY);
  });

  it("omits the field when the key cannot be read, and starts reporting once sshd generates it", async () => {
    let key: string | null = null; // sshd has not generated its host key yet
    const rig = makeRigWithHostKey({ read: async () => key });
    await rig.loop.start();
    expect(rig.client.heartbeats[0]?.worker_ssh_host_key).toBeUndefined();
    key = KEY; // runtime generation happens after boot
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rig.client.heartbeats[1]?.worker_ssh_host_key).toBe(KEY);
    await rig.loop.stop();
  });

  it("an unreadable/throwing reader never fails the heartbeat", async () => {
    const rig = makeRigWithHostKey({ read: async () => { throw new Error("fs fault"); } });
    await rig.loop.start();
    expect(rig.client.heartbeats[0]?.worker_ssh_host_key).toBeUndefined();
    await rig.loop.stop();
  });

  it("a loop without the composed reader keeps the field omitted (legacy behavior)", async () => {
    const rig = makeRig();
    await rig.loop.start();
    expect(rig.client.heartbeats[0]?.worker_ssh_host_key).toBeUndefined();
    await rig.loop.stop();
  });
});
