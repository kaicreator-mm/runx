/**
 * SSH S3 — shared protocol contract between the independent OS watchdog
 * child (detached process) and its parent-side supervisor (T07).
 *
 * Both sides validate the options file with the same function: the parent
 * is the only writer, the child is the only reader, and neither trusts the
 * other beyond this validated surface. The child never assumes CP
 * authority locally — grant/currentness reads are IPC round-trips whose
 * failure is a fail-closed stale verdict.
 */
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { V06SshSystemdSession } from "./v06-ssh-session-fencing.ts";

/** argv marker identifying the forked watchdog child. */
export const V06_SSH_WATCHDOG_ARG = "--v06-ssh-watchdog-child";
export const V06_SSH_WATCHDOG_OPTIONS_FILE = "v06-ssh-watchdog.options.json";
export const V06_SSH_WATCHDOG_LOCK_FILE = "v06-ssh-watchdog.lock";
export const V06_SSH_WATCHDOG_RECEIPT_FILE = "v06-ssh-watchdog-receipt.json";
/** Fork target resolved relative to the supervisor module. */
export const V06_SSH_WATCHDOG_CHILD_FILE = "v06-ssh-watchdog-child.ts";

export type V06SshWatchdogOsDriver = {
  attestUnit(session: V06SshSystemdSession): Promise<boolean>;
  unitAlive(unit: string): Promise<boolean>;
  terminateUnit(unit: string): Promise<"TERMINATED" | "ALREADY_GONE" | "UNKNOWN">;
};

export interface V06SshWatchdogChildOptions {
  run_id: string;
  run_dir: string;
  heartbeat_ms: number;
  request_timeout_ms: number;
  sweep_interval_ms: number;
  sweep_batch_limit: number;
  driver_module_path: string;
}

export type V06SshWatchdogChildResult =
  | { reason: "stopped"; exit_code: 0 | 1; receipt: V06SshWatchdogReceipt | null }
  | { reason: "parent-lost"; exit_code: 0 | 1; receipt: V06SshWatchdogReceipt | null }
  | { reason: "no-hello"; exit_code: 0 }
  | { reason: "already-running"; exit_code: 3 }
  | { reason: "invalid-options"; exit_code: 2 };

export interface V06SshWatchdogReceipt {
  schema: "runx/v06-ssh-watchdog-receipt/v1";
  run_id: string;
  pid: number;
  reason: "ipc-lost" | "heartbeat-timeout" | "controlled-stop";
  finished_at: string;
  units: Array<{ unit: string; grant_id: string; outcome: string; verified: boolean }>;
  verified_kills: number;
  unconfirmed: number;
  remaining_bound: number;
}

export interface V06SshWatchdogChildIo {
  /** Errors from a lost channel are swallowed by the implementer. */
  send(message: unknown): void;
  onMessage(listener: (message: unknown) => void): void;
  onDisconnect(listener: () => void): void;
}

const clamp = (v: number, min: number, max: number) =>
  Math.floor(Math.min(Math.max(v, min), max));
export const WATCHDOG_HEARTBEAT_MIN = 250, WATCHDOG_HEARTBEAT_MAX = 60_000, WATCHDOG_HEARTBEAT_DEFAULT = 1_500;
export const WATCHDOG_TIMEOUT_MIN = 250, WATCHDOG_TIMEOUT_MAX = 30_000, WATCHDOG_TIMEOUT_DEFAULT = 8_000;
export const WATCHDOG_SWEEP_MIN = 200, WATCHDOG_SWEEP_MAX = 3_600_000, WATCHDOG_SWEEP_DEFAULT = 30_000;
export const WATCHDOG_BATCH_MIN = 1, WATCHDOG_BATCH_MAX = 256, WATCHDOG_BATCH_DEFAULT = 64;

/**
 * Zombie-aware, FAIL-CLOSED pid liveness. A pid is proven dead ONLY when
 * /proc shows state Z (already exited, awaiting reap) or the signal probe
 * answers ESRCH. An unreadable /proc (EACCES, hidepid, transient IO error)
 * is NOT proof of death: fall back to kill(pid, 0), where EPERM means the
 * process exists (owned by another user) and any other failure keeps the
 * fail-closed alive verdict. Seams are test-only injection points.
 */
export function v06PidAlive(pid: number, seams: {
  readStat?: (pid: number) => string;
  kill0?: (pid: number) => void;
} = {}): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "linux" || seams.readStat != null) {
    const readStat = seams.readStat ?? ((p: number) => readFileSync(`/proc/${p}/stat`, "utf8"));
    try {
      const stat = readStat(pid);
      return stat.slice(stat.lastIndexOf(")") + 2).trimStart().split(" ")[0] !== "Z";
    } catch {
      // Ambiguous: /proc unreadable is not proof of death — probe on.
    }
  }
  const kill0 = seams.kill0 ?? ((p: number) => { process.kill(p, 0); });
  try { kill0(pid); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== "ESRCH"; }
}

const safePath = (raw: unknown, max: number): raw is string =>
  typeof raw === "string" && isAbsolute(raw) && !raw.includes("..") &&
  raw.length <= max && !/[\r\n\x00]/.test(raw);

/** Validate the options-file payload (both writer and reader run this). */
export function validateV06SshWatchdogFileOptions(raw: unknown):
  V06SshWatchdogChildOptions | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.run_id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(v.run_id) ||
      !safePath(v.run_dir, 200) || !safePath(v.driver_module_path, 400) ||
      !Number.isFinite(v.heartbeat_ms) || !Number.isFinite(v.request_timeout_ms) ||
      !Number.isFinite(v.sweep_interval_ms) || !Number.isFinite(v.sweep_batch_limit)) {
    return null;
  }
  return {
    run_id: v.run_id,
    run_dir: v.run_dir,
    driver_module_path: v.driver_module_path,
    heartbeat_ms: clamp(v.heartbeat_ms as number, WATCHDOG_HEARTBEAT_MIN, WATCHDOG_HEARTBEAT_MAX),
    request_timeout_ms: clamp(v.request_timeout_ms as number, WATCHDOG_TIMEOUT_MIN, WATCHDOG_TIMEOUT_MAX),
    sweep_interval_ms: clamp(v.sweep_interval_ms as number, WATCHDOG_SWEEP_MIN, WATCHDOG_SWEEP_MAX),
    sweep_batch_limit: clamp(v.sweep_batch_limit as number, WATCHDOG_BATCH_MIN, WATCHDOG_BATCH_MAX),
  };
}
