/**
 * Linux-only production binding for S3 authenticated local UNIX peers.
 * Uses a separately installed root-owned native SO_PEERCRED helper on fd3.
 * The Linux kernel, not request JSON or SSH args, supplies peer PID/UID.
 *
 * Also verifies the live /proc peer belongs to the pinned Node24 OpenSSH
 * lookup executable AND a dedicated runx-ssh@... systemd cgroup. It obtains
 * the current systemd InvocationID; S3 bind() separately re-attests it.
 *
 * No native binary installed by regular "ecf serve"; missing binary => DENY.
 */
import { spawn, execFile } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import type { Socket } from "node:net";
import { promisify } from "node:util";
import { parseV06SshdCgroup } from "./v06-ssh-session-fencing.ts";
import type { V06SshSystemdSession } from "./v06-ssh-session-fencing.ts";

const exec = promisify(execFile);
const PEERCRED_DEADLINE_MS = 1200;
type Credential = { pid: number; uid: number; gid: number };
function secureRootOwnedFile(file: string): boolean {
  if (!/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(file) ||
      file.includes("..")) return false;
  try {
    const binary = lstatSync(file);
    const parent = lstatSync(dirname(file));
    return binary.isFile() && !binary.isSymbolicLink() && binary.uid === 0 &&
      (binary.mode & 0o022) === 0 &&
      parent.isDirectory() && !parent.isSymbolicLink() &&
      parent.uid === 0 && (parent.mode & 0o022) === 0;
  } catch { return false; }
}
/** Node child_process passes the accepted Socket as inherited fd3.
 * Native helper uses getsockopt(fd3, SOL_SOCKET, SO_PEERCRED).
 * No stderr/stdout from an unauthenticated peer is exposed to caller. */
export async function getV06LinuxPeerCredentials(
  peer: Socket,
  nativeHelperPath: string,
  /** Unit tests can replace only the local helper binary execution, never
   * the production trusted peer resolution policy. */
  allowedTestHelperPath?: string,
): Promise<Credential | null> {
  if (process.platform !== "linux" ||
      !(allowedTestHelperPath === nativeHelperPath ||
        secureRootOwnedFile(nativeHelperPath))) return null;
  return new Promise(resolve => {
    let done = false;
    let bytes = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const complete = (value: Credential | null) => {
      if (done) return;
      done = true;
      if (timer != null) clearTimeout(timer);
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(nativeHelperPath, [], {
        stdio: ["ignore", "pipe", "ignore", peer],
        shell: false,
      });
    } catch { complete(null); return; }
    timer = setTimeout(() => { child.kill("SIGKILL"); complete(null); }, PEERCRED_DEADLINE_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.toString("utf8");
      if (bytes.length > 96) { child.kill("SIGKILL"); complete(null); }
    });
    child.on("error", () => complete(null));
    child.on("close", code => {
      const match = code === 0 && !done
        ? /^(\d{1,10}) (\d{1,10}) (\d{1,10})\n$/.exec(bytes)
        : null;
      if (match == null) return complete(null);
      const [pid, uid, gid] = match.slice(1).map(Number);
      if ([pid, uid, gid].some(x => !Number.isSafeInteger(x)) ||
          !(pid! > 1) || uid! < 0 || gid! < 0) return complete(null);
      complete({ pid: pid!, uid: uid!, gid: gid! });
    });
  });
}

export function createV06LinuxUnixPeerVerifier(options: {
  nativeHelperPath: string;
  /** Operator-provisioned numeric OS UID of dedicated lookup account. */
  lookupUid: number;
  /** Pinned trusted Node runtime and AuthorizedKeysCommand entrypoint. */
  expectedNodeExecutable: string;
  expectedAuthorizedKeysEntrypoint: string;
  /** Fixed systemctl binary, no shell. */
  systemctlExecutable?: string;
  /** Internal ONLY: test binary compiled under /tmp (not for serve configs).
   * Never pass from user config or an HTTP/MCP request. */
  allowedTestHelperPath?: string;
}): (peer: Socket) => Promise<V06SshSystemdSession | null> {
  const systemctl = options.systemctlExecutable ?? "/usr/bin/systemctl";
  const absolutePath = (s: string) =>
    /^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(s) && !s.includes("..");
  if (!Number.isSafeInteger(options.lookupUid) || options.lookupUid <= 0 ||
      !absolutePath(options.nativeHelperPath) ||
      !absolutePath(options.expectedNodeExecutable) ||
      !absolutePath(options.expectedAuthorizedKeysEntrypoint) ||
      !absolutePath(systemctl)) throw new Error("invalid trusted SSH peer credentials configuration");
  return async peer => {
    try {
      const cred = await getV06LinuxPeerCredentials(
        peer, options.nativeHelperPath, options.allowedTestHelperPath,
      );
      if (cred == null || cred.uid !== options.lookupUid) return null;
      // A PID returned by the KERNEL is not itself sufficient after a race:
      // recheck live /proc ownership/exe/command/cgroup and recheck once
      // more after systemd lookup. Any exited helper or PID reuse -> denial.
      const proc = "/proc/" + cred.pid;
      async function live(): Promise<{ unit: string; cgroup: string } | null> {
        const status = readFileSync(proc + "/status", "utf8");
        const uid = /^Uid:\s+(\d+)\s/m.exec(status);
        if (uid == null || Number(uid[1]) !== cred.uid) return null;
        if (realpathSync(proc + "/exe") !== realpathSync(options.expectedNodeExecutable))
          return null;
        const cmd = readFileSync(proc + "/cmdline", "utf8").split("\0");
        // The registered helper is a specific root-owned implementation;
        // reject arbitrary Node commands from the lookup account.
        if (cmd[1] !== options.expectedAuthorizedKeysEntrypoint) return null;
        return parseV06SshdCgroup(readFileSync(proc + "/cgroup", "utf8"));
      }
      const info = await live();
      if (info == null) return null;
      const { stdout } = await exec(systemctl, [
        "show", "--value", "--property=InvocationID", info.unit,
      ], { encoding: "utf8", timeout: 1500, maxBuffer: 256 });
      const invocation = stdout.trim();
      if (!/^[0-9a-f]{32}$/.test(invocation)) return null;
      const after = await live();
      if (after == null || after.unit !== info.unit || after.cgroup !== info.cgroup)
        return null;
      return { ...info, invocation_id: invocation };
    } catch { return null; }
  };
}
