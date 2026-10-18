/**
 * SSH S3: safety barrier after Gateway/CP supervisor restart.
 *
 * Previously active SSH TCP sessions can outlive the in-memory Grant→OS-unit
 * map. A new supervisor MUST hold public SSH admission OFF, enumerate every
 * dedicated runx-ssh@ connection unit with trusted OS provenance, stop all
 * orphaned invocations, and verify none remain BEFORE enabling new sessions.
 * This explicitly does NOT claim per-Grant no-collateral behavior during a
 * restart: reconnect is required, and that fail-closed disruption is audited.
 */
import {
  parseV06SystemdSshUnit,
} from "./v06-ssh-session-fencing.ts";
import type { V06SshSystemdSession } from "./v06-ssh-session-fencing.ts";

export type V06SshRestartResult =
  | { state: "READY"; terminated_units: readonly string[] }
  | { state: "BLOCKED"; reason: string; terminated_units: readonly string[] };

export interface V06SshRestartPorts {
  /** Must actually stop/disable socket intake and confirm it is no longer
   * listening. Unverified stop or post-stop restart must not be considered
   * quiescence. This is a privileged operator-owned OS operation. */
  pauseAndVerifySshIntake(): Promise<boolean>;
  /** Trusted COMPLETE list of live dedicated systemd sshd units. Not a
   * cached CP map or user-declared list; fail on inaccessible enumeration. */
  listLiveDedicatedUnits(): Promise<readonly V06SshSystemdSession[]>;
  /** Native systemd attestation of exact unit/cgroup/InvocationID. */
  attestUnit(session: V06SshSystemdSession): Promise<boolean>;
  /** Terminate the exact original activation only; UNKNOWN if instance
   * changed between attestation and a destructive systemd stop. */
  terminateExactInvocation(session: V06SshSystemdSession):
    Promise<"TERMINATED" | "ALREADY_GONE" | "UNKNOWN">;
  /** Must not re-enable intake unless caller has finished an independent
   * OS-level watcher registration. Never auto-open public SSH on failure. */
  resumeSshIntakeAfterWatchdogReady(): Promise<boolean>;
}
export async function reconcileV06SshSessionsAfterRestart(
  p: V06SshRestartPorts,
): Promise<V06SshRestartResult> {
  const terminated: string[] = [];
  const blocked = (reason: string): V06SshRestartResult =>
    ({ state: "BLOCKED", reason, terminated_units: terminated });
  try {
    if (!(await p.pauseAndVerifySshIntake()))
      return blocked("cannot prove SSH socket intake stopped");
    const sessions = await p.listLiveDedicatedUnits();
    const unique = new Set<string>();
    for (const session of sessions) {
      if (parseV06SystemdSshUnit(session.unit) !== session.unit ||
          !session.cgroup.endsWith("/" + session.unit) ||
          session.cgroup.includes("..") ||
          !/^[0-9a-f]{32}$/.test(session.invocation_id) ||
          unique.has(session.unit)) {
        return blocked("unsafe or duplicate dedicated SSH unit in OS enumeration");
      }
      unique.add(session.unit);
    }
    for (const session of sessions) {
      // No guessing by last known PID or service name. Any identity drift
      // blocks startup rather than killing a potentially different process.
      if (!(await p.attestUnit(session)))
        return blocked("OS identity changed before orphan termination");
      const outcome = await p.terminateExactInvocation(session);
      if (outcome === "UNKNOWN")
        return blocked("OS orphan termination was not confirmed");
      terminated.push(session.unit);
    }
    if ((await p.listLiveDedicatedUnits()).length !== 0)
      return blocked("dedicated SSH sessions remain after reconciliation");
    if (!(await p.resumeSshIntakeAfterWatchdogReady()))
      return blocked("session watchdog or socket reopen unavailable");
    return { state: "READY", terminated_units: terminated };
  } catch {
    return blocked("OS reconciliation unavailable; SSH remains disabled");
  }
}
