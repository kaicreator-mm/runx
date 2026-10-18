import { describe, expect, it, vi } from "vitest";
import { reconcileV06SshSessionsAfterRestart } from "../src/v06-ssh-startup-reconcile.ts";

const session = (n: string) => ({
  unit: "runx-ssh@" + n + ".service",
  cgroup: "/system.slice/runx-ssh@" + n + ".service",
  invocation_id: (n === "a" ? "a" : "b").repeat(32),
});
function rig() {
  const active = new Map([["runx-ssh@a.service", session("a")],
    ["runx-ssh@b.service", session("b")]]);
  const events: string[] = [];
  const pauseAndVerifySshIntake = vi.fn(async () => {
    events.push("pause"); return true;
  });
  const listLiveDedicatedUnits = vi.fn(async () => {
    events.push("list"); return [...active.values()];
  });
  const attestUnit = vi.fn(async (s: ReturnType<typeof session>) => {
    events.push("attest " + s.unit);
    return active.get(s.unit)?.invocation_id === s.invocation_id;
  });
  const terminateExactInvocation = vi.fn(async (s: ReturnType<typeof session>):
    Promise<"TERMINATED" | "ALREADY_GONE" | "UNKNOWN"> => {
    events.push("stop " + s.unit);
    if (active.get(s.unit)?.invocation_id !== s.invocation_id) return "UNKNOWN";
    active.delete(s.unit);
    return "TERMINATED";
  });
  const resumeSshIntakeAfterWatchdogReady = vi.fn(async () => {
    events.push("resume"); return true;
  });
  const ports = { pauseAndVerifySshIntake, listLiveDedicatedUnits, attestUnit,
    terminateExactInvocation, resumeSshIntakeAfterWatchdogReady };
  return { ports, active, events };
}
describe("S3 fail-closed orphaned SSH connections on CP restart", () => {
  it("pauses admission, terminates ONLY named dedicated units, proves none remain, then resumes", async () => {
    const x = rig();
    expect(await reconcileV06SshSessionsAfterRestart(x.ports)).toEqual({
      state: "READY", terminated_units: ["runx-ssh@a.service", "runx-ssh@b.service"],
    });
    expect(x.events).toEqual([
      "pause", "list", "attest runx-ssh@a.service", "stop runx-ssh@a.service",
      "attest runx-ssh@b.service", "stop runx-ssh@b.service", "list", "resume",
    ]);
  });
  it("cannot resume intake if OS cannot prove socket is stopped", async () => {
    const x = rig();
    x.ports.pauseAndVerifySshIntake.mockResolvedValueOnce(false);
    expect((await reconcileV06SshSessionsAfterRestart(x.ports)).state).toBe("BLOCKED");
    expect(x.ports.listLiveDedicatedUnits).not.toHaveBeenCalled();
    expect(x.ports.resumeSshIntakeAfterWatchdogReady).not.toHaveBeenCalled();
  });
  it("never kills a newly reused systemd invocation or broad service", async () => {
    const x = rig();
    x.ports.attestUnit.mockResolvedValueOnce(false);
    expect((await reconcileV06SshSessionsAfterRestart(x.ports)).state).toBe("BLOCKED");
    expect(x.ports.terminateExactInvocation).not.toHaveBeenCalled();
    const y = rig();
    y.ports.listLiveDedicatedUnits.mockResolvedValueOnce([{
      ...session("a"), unit: "sshd.service",
    }]);
    expect((await reconcileV06SshSessionsAfterRestart(y.ports)).state).toBe("BLOCKED");
    expect(y.ports.terminateExactInvocation).not.toHaveBeenCalled();
  });
  it("must NOT reopen public socket on unknown OS termination or new orphan", async () => {
    const x = rig();
    x.ports.terminateExactInvocation.mockResolvedValueOnce("UNKNOWN");
    expect((await reconcileV06SshSessionsAfterRestart(x.ports)).state).toBe("BLOCKED");
    expect(x.ports.resumeSshIntakeAfterWatchdogReady).not.toHaveBeenCalled();
    const y = rig();
    y.ports.listLiveDedicatedUnits.mockResolvedValueOnce([]);
    expect((await reconcileV06SshSessionsAfterRestart(y.ports)).state).toBe("BLOCKED");
    expect(y.ports.resumeSshIntakeAfterWatchdogReady).not.toHaveBeenCalled();
  });
  it("refuses to reopen unless watchdog readiness is positively confirmed", async () => {
    const x = rig();
    x.ports.resumeSshIntakeAfterWatchdogReady.mockResolvedValueOnce(false);
    expect((await reconcileV06SshSessionsAfterRestart(x.ports)).state).toBe("BLOCKED");
    expect(x.active.size).toBe(0);
  });
});
