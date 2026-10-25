import { readFileSync } from "node:fs";

/**
 * Zombie-aware, fail-closed PID liveness. /proc state Z proves an exited
 * process awaiting reap; an unreadable /proc is not proof of death. EPERM from
 * the signal probe still means the process exists; only ESRCH proves absence.
 */
export function pidIsAlive(pid: number, seams: {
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
      // Ambiguous: continue to the signal probe rather than inventing death.
    }
  }
  const kill0 = seams.kill0 ?? ((p: number) => { process.kill(p, 0); });
  try { kill0(pid); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== "ESRCH"; }
}
