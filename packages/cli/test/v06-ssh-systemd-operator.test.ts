import { describe, expect, it, vi } from "vitest";
import {
  createV06LinuxSshSystemdOperator, readOwnV06SystemdSshSession,
} from "../src/v06-ssh-systemd-operator.ts";

function rig(stopActive = "inactive") {
  const units = new Map([
    ["runx-ssh@one.service", { active: "active", cgroup: "/system.slice/runx-ssh@one.service", invocation: "a".repeat(32) }],
    ["runx-ssh@two.service", { active: "active", cgroup: "/system.slice/runx-ssh@two.service", invocation: "b".repeat(32) }],
  ]);
  const runner = vi.fn(async (args: readonly string[]) => {
    const [action, arg] = args;
    const unit = action === "stop" ? arg : args[3];
    const state = unit == null ? undefined : units.get(unit);
    if (state == null) throw new Error("unit missing");
    if (action === "show" && arg === "--value") {
      if (args[2] === "--property=ControlGroup") return state.cgroup + "\n";
      if (args[2] === "--property=InvocationID") return state.invocation + "\n";
      if (args[2] === "--property=ActiveState") return state.active + "\n";
    }
    if (action === "stop") {
      state.active = stopActive;
      state.cgroup = "";
      return "";
    }
    throw new Error("unexpected systemctl invocation");
  });
  const operator = createV06LinuxSshSystemdOperator({ runner });
  return { units, runner, operator };
}

describe("SSH S3 real systemctl per-service operator", () => {
  it("extracts OS-owned cgroup session, rejecting rogue controller/source", () => {
    expect(readOwnV06SystemdSshSession(
      () => "0::/system.slice/runx-ssh@one.service\n",
    )).toEqual({
      unit: "runx-ssh@one.service",
      cgroup: "/system.slice/runx-ssh@one.service",
    });
    expect(readOwnV06SystemdSshSession(() => "0::/system.slice/ssh.service\n")).toBeNull();
    expect(readOwnV06SystemdSshSession(() => { throw new Error("proc hidden"); })).toBeNull();
  });
  it("attests current unit from systemctl show and stops only targeted connection", async () => {
    const x = rig();
    const session = {
      unit: "runx-ssh@one.service",
      cgroup: "/system.slice/runx-ssh@one.service",
      invocation_id: "a".repeat(32),
    };
    expect(await x.operator.attestUnit(session)).toBe(true);
    expect(await x.operator.attestUnit({
      ...session, cgroup: "/system.slice/runx-ssh@two.service",
    })).toBe(false);
    expect(await x.operator.attestUnit({
      ...session, invocation_id: "b".repeat(32),
    })).toBe(false);
    expect(await x.operator.terminateUnit(session.unit)).toBe("TERMINATED");
    expect(x.units.get("runx-ssh@two.service")?.active).toBe("active");
    expect(await x.operator.terminateUnit(session.unit)).toBe("ALREADY_GONE");
    expect(x.runner.mock.calls.filter(call => call[0][0] === "stop"))
      .toEqual([[["stop", "runx-ssh@one.service"]]]);
  });
  it.each(["failed", "dead"])("treats %s with an empty cgroup as gone so revoke can finish", async (stopActive) => {
    const x = rig(stopActive);
    const unit = "runx-ssh@one.service";
    expect(await x.operator.terminateUnit(unit)).toBe("TERMINATED");
    expect(await x.operator.unitAlive(unit)).toBe(false);
    expect(await x.operator.terminateUnit(unit)).toBe("ALREADY_GONE");
  });
  it("keeps failed or malformed states possibly alive while a cgroup remains", async () => {
    const x = rig();
    const state = x.units.get("runx-ssh@one.service")!;
    state.active = "failed";
    expect(await x.operator.unitAlive("runx-ssh@one.service")).toBe(true);
    state.active = "unrecognized";
    state.cgroup = "";
    expect(await x.operator.unitAlive("runx-ssh@one.service")).toBe(true);
  });
  it("rejects arbitrary systemd unit path before any OS mutation", async () => {
    const x = rig();
    await expect(x.operator.terminateUnit("ssh.service")).rejects.toThrow();
    await expect(x.operator.terminateUnit("runx-ssh@../../foo.service")).rejects.toThrow();
    expect(x.runner).not.toHaveBeenCalled();
  });
  it("returns UNKNOWN when systemctl cannot prove targeted kill", async () => {
    const x = rig();
    x.runner.mockImplementationOnce(async () => { throw new Error("systemd D-Bus down"); });
    expect(await x.operator.terminateUnit("runx-ssh@one.service")).toBe("UNKNOWN");
    expect(x.units.get("runx-ssh@one.service")?.active).toBe("active");
  });
});
