/**
 * S3 Linux operator backend for per-connection systemd OpenSSH session units.
 * All effects use execFile/argv (never shell). The trusted lookup process
 * obtains its OWN cgroup from /proc/self/cgroup; user-supplied unit/PID is
 * not an authorization source. Caller must gate live Grant/currentness first.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import {
  parseV06SshdCgroup, parseV06SystemdSshUnit,
} from "./v06-ssh-session-fencing.ts";
import type { V06SshSessionFencingPorts, V06SshSystemdSession } from "./v06-ssh-session-fencing.ts";

const exec = promisify(execFile);
type Runner = (args: readonly string[]) => Promise<string>;
function commandPath(raw: string): string {
  if (!/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(raw) ||
      raw.includes("..")) throw new Error("unsafe operator systemctl binary");
  return raw;
}
export function readOwnV06SystemdSshSession(read: () => string =
  () => readFileSync("/proc/self/cgroup", "utf8")): Pick<V06SshSystemdSession, "unit" | "cgroup"> | null {
  try { return parseV06SshdCgroup(read()); }
  catch { return null; }
}
export function createV06LinuxSshSystemdOperator(options: {
  systemctlExecutable?: string;
  /** Injection only for deterministic test; real operator execs fixed systemctl. */
  runner?: Runner;
} = {}): Pick<V06SshSessionFencingPorts,
  "attestUnit" | "unitAlive" | "terminateUnit"> {
  const executable = commandPath(options.systemctlExecutable ?? "/usr/bin/systemctl");
  const run: Runner = options.runner ?? (async args => {
    const result = await exec(executable, [...args], {
      encoding: "utf8", timeout: 4000, maxBuffer: 8192,
    });
    return result.stdout;
  });
  function checked(unit: string): string {
    if (parseV06SystemdSshUnit(unit) !== unit) throw new Error("untrusted sshd systemd unit");
    return unit;
  }
  async function show(unit: string, property: "ActiveState" | "ControlGroup" | "InvocationID") {
    return (await run(["show", "--value", "--property=" + property, checked(unit)])).trim();
  }
  async function live(unit: string): Promise<boolean> {
    const [active, group] = await Promise.all([
      show(unit, "ActiveState"), show(unit, "ControlGroup"),
    ]);
    // Fail closed: malformed/unknown outcomes mean "possibly alive".
    // Only a terminal inactive service with NO cgroup is positively gone.
    // Per-connection sshd commonly ends as failed (non-zero exit), not inactive;
    // treating that empty-cgroup terminal state as live makes fencing UNKNOWN
    // forever. A failed unit that still HAS a cgroup remains possibly alive.
    return !(group === "" && (active === "inactive" || active === "failed" || active === "dead"));
  }
  return {
    async attestUnit(session) {
      try {
        if (parseV06SystemdSshUnit(session.unit) !== session.unit ||
            !session.cgroup.startsWith("/") ||
            !session.cgroup.endsWith("/" + session.unit)) return false;
        const [group, active, invocation] = await Promise.all([
          show(session.unit, "ControlGroup"), show(session.unit, "ActiveState"),
          show(session.unit, "InvocationID"),
        ]);
        return group === session.cgroup && active === "active" &&
          /^[0-9a-f]{32}$/.test(invocation) && invocation === session.invocation_id;
      } catch { return false; }
    },
    async unitAlive(unit) {
      return live(checked(unit));
    },
    async terminateUnit(unit) {
      checked(unit);
      try {
        if (!(await live(unit))) return "ALREADY_GONE";
        // systemctl stop applies dedicated KillMode=control-group;
        // it does NOT touch admin sshd or other runx-ssh@ instances.
        await run(["stop", unit]);
        return (await live(unit)) ? "UNKNOWN" : "TERMINATED";
      } catch { return "UNKNOWN"; }
    },
  };
}
