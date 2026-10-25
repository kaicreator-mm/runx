/**
 * T07 evidence driver: file-backed fake OS unit state shared between the
 * test process (parent-side reconciliation control ports) and the watchdog
 * child (which loads THIS module in its own process as its OS driver). The
 * JSON state file is the single source of truth for which dedicated SSH
 * units are alive — like a real systemd state store, both sides observe the
 * same world. State path comes from the V06_SSH_WATCHDOG_FAKE_OS_STATE env
 * var, inherited by the forked watchdog child from the test/supervisor.
 */
import { readFileSync, writeFileSync } from "node:fs";

const statePath = process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE;
if (typeof statePath !== "string" || statePath.length === 0) {
  throw new Error("V06_SSH_WATCHDOG_FAKE_OS_STATE state path is required");
}

const read = () => JSON.parse(readFileSync(statePath, "utf8"));
const write = (state) => writeFileSync(statePath, JSON.stringify(state));

export default {
  async attestUnit(session) {
    const unit = read().units[session.unit];
    return unit != null && unit.alive === true &&
      unit.invocation_id === session.invocation_id;
  },
  async unitAlive(unit) {
    const entry = read().units[unit];
    return entry != null && entry.alive === true;
  },
  async terminateUnit(unit) {
    const state = read();
    const entry = state.units[unit];
    if (entry == null || entry.alive !== true) return "ALREADY_GONE";
    entry.alive = false;
    write(state);
    return "TERMINATED";
  },
};
