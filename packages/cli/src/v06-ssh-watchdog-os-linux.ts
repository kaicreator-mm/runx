/**
 * SSH S3 — production OS driver for the independent watchdog child (T07).
 *
 * The child loads this module IN ITS OWN PROCESS and exercises the real
 * Linux systemd operator: exact per-connection unit attestation, liveness
 * and KillMode=control-group scoped termination. No injection, no shell,
 * no caller-supplied PIDs. Used by default when the composition does not
 * pin an evidence-driver override.
 */
import { createV06LinuxSshSystemdOperator } from "./v06-ssh-systemd-operator.ts";
import type { V06SshWatchdogOsDriver } from "./v06-ssh-watchdog-child.ts";

const operator = createV06LinuxSshSystemdOperator();

const driver: V06SshWatchdogOsDriver = {
  attestUnit: (session) => operator.attestUnit(session),
  unitAlive: (unit) => operator.unitAlive(unit),
  terminateUnit: (unit) => operator.terminateUnit(unit),
};
export default driver;
