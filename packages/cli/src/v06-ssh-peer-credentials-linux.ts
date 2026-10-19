/**
 * S3 — real Linux host adapter for `verifyUnixPeer`.
 *
 * Trust chain, every link kernel- or systemd-attested, never client-declared:
 *   1. SO_PEERCRED on the LIVE accepted UNIX socket. Node exposes no
 *      getsockopt API, so a fixed-argv python3 helper receives the connection
 *      as fd 3 and reads struct ucred { pid, uid, gid } from the kernel.
 *   2. /proc/<pid>/cgroup — the per-connection systemd unit cgroup — plus a
 *      /proc/<pid>/status real-UID cross-check against the kernel ucred,
 *      narrowing the PID-reuse window between the two reads.
 *   3. `systemctl show` InvocationID + ControlGroup for that exact unit;
 *      ControlGroup must equal the kernel cgroup path byte-for-byte.
 * Any failure, ambiguity or drift returns null (fail closed). Production uses
 * the system manager; the userManager option exists only for unprivileged
 * operator evidence hosts.
 */
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Socket } from "node:net";
import { promisify } from "node:util";
import {
  parseV06SshdCgroup,
} from "./v06-ssh-session-fencing.ts";
import type {
  V06SshSystemdSession,
} from "./v06-ssh-session-fencing.ts";

const execFileAsync = promisify(execFile);
// Linux SO_PEERCRED == 17; fixed script, no caller input reaches it.
const PEERCRED_HELPER = [
  "import socket,struct",
  "s=socket.socket(fileno=3)",
  "pid,uid,gid=struct.unpack('3i',s.getsockopt(socket.SOL_SOCKET,17,12))",
  "print(pid,uid,gid)",
].join("\n");

function liveFd(peer: Socket): number | null {
  const handle = (peer as unknown as { _handle?: { fd?: unknown } })._handle;
  return typeof handle?.fd === "number" && Number.isInteger(handle.fd) &&
    handle.fd >= 0 ? handle.fd : null;
}

export function createV06LinuxUnixPeerVerifier(options: {
  pythonExecutable?: string;
  systemctlExecutable?: string;
  /** Query the per-user manager (unprivileged evidence hosts only). */
  userManager?: boolean;
  timeoutMs?: number;
} = {}): (peer: Socket) => Promise<V06SshSystemdSession | null> {
  const python = options.pythonExecutable ?? "/usr/bin/python3";
  const systemctl = options.systemctlExecutable ?? "/usr/bin/systemctl";
  const scopeArgs = options.userManager === true ? ["--user"] : [];
  const timeout = Math.min(Math.max(options.timeoutMs ?? 2000, 200), 5000);
  return async (peer: Socket): Promise<V06SshSystemdSession | null> => {
    try {
      const fd = liveFd(peer);
      if (fd == null) return null;
      const cred = await new Promise<string | null>(resolve => {
        // The LIVE connection is fd 3 of the helper; the kernel fills ucred.
        const child = spawn(python, ["-c", PEERCRED_HELPER], {
          stdio: ["ignore", "pipe", "pipe", peer],
        });
        const timer = setTimeout(() => child.kill(), timeout);
        let out = "";
        child.stdout?.on("data", (d: Buffer) => { out += d.toString("utf8"); });
        child.on("error", () => { clearTimeout(timer); resolve(null); });
        child.on("close", code => {
          clearTimeout(timer);
          resolve(code === 0 ? out : null);
        });
      });
      const m = cred != null
        ? /^([1-9]\d{0,9}) (\d{1,10}) \d{1,10}\n$/.exec(cred) : null;
      if (m == null) return null;
      const pid = m[1]!;
      const uid = m[2]!;
      const parsed = parseV06SshdCgroup(
        readFileSync("/proc/" + pid + "/cgroup", "utf8"));
      if (parsed == null) return null;
      // PID-reuse guard: the process behind <pid> must still run as the
      // kernel-attested peer UID.
      const status = readFileSync("/proc/" + pid + "/status", "utf8");
      const uidLine = status.split("\n").find(l => l.startsWith("Uid:"));
      if (uidLine == null || uidLine.split(/\s+/)[1] !== uid) return null;
      const shown = await execFileAsync(systemctl, [
        ...scopeArgs, "show",
        "--property=InvocationID", "--property=ControlGroup", parsed.unit,
      ], { encoding: "utf8", timeout, maxBuffer: 4096 });
      // key=value form: systemd does NOT honor requested property order.
      const props = new Map(shown.stdout.trim().split("\n").map(line => {
        const i = line.indexOf("=");
        return [line.slice(0, i), line.slice(i + 1)] as const;
      }));
      const invocationId = props.get("InvocationID") ?? "";
      const controlGroup = props.get("ControlGroup") ?? "";
      if (!/^[0-9a-f]{32}$/.test(invocationId)) return null;
      if (controlGroup !== parsed.cgroup) return null;
      return {
        unit: parsed.unit, cgroup: parsed.cgroup, invocation_id: invocationId,
      };
    } catch {
      return null;
    }
  };
}
