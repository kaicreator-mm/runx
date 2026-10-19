/**
 * SSH S3 — targeted, fail-closed one-systemd-unit-per-SSH-connection fencing.
 *
 * This coordinator accepts *only* an OS-attested session identity and a fresh
 * authoritative CP Grant. It does not mint grants, accept client-declared
 * PIDs/units, or implement SSH. Production must bind the sshd authentication
 * process to its genuine systemd cgroup and run sweep periodically, with a
 * crash-independent watchdog, before S3 can be qualified.
 */
import { V06SshAccessGrantSchema } from "../../contracts/src/v06-ssh-access.ts";
import type { V06SshAccessGrant } from "../../contracts/src/v06-ssh-access.ts";

export type V06SshSystemdSession = {
  /** Validated real instance name, owned by systemd Accept=yes service. */
  unit: string;
  /** Verified kernel cgroup path for the same sshd connection. */
  cgroup: string;
  /** systemd InvocationID pins one activation; unit names can be reused. */
  invocation_id: string;
};
export type V06SshSessionFencingOutcome =
  | { state: "FENCED"; unit: string; grant_id: string }
  | { state: "ALREADY_GONE"; unit: string; grant_id: string }
  | { state: "UNKNOWN"; unit: string; grant_id: string; reason: string };
export type V06SshSessionBindingOutcome =
  | { state: "BOUND"; unit: string; grant_id: string }
  | { state: "DENIED" | "UNAVAILABLE"; reason: string };

export function parseV06SystemdSshUnit(raw: string): string | null {
  // No arbitrary systemd units, shells, dot segments, PID, slash or wildcard.
  // Real systemd socket activation (Accept=yes) embeds the connection tuple
  // with literal colons: runx-ssh@0-10.0.0.1:2222-192.0.2.8:51000.service
  return /^runx-ssh@[A-Za-z0-9_][A-Za-z0-9_.:\\-]{0,128}\.service$/.test(raw) &&
      !raw.includes("..") ? raw : null;
}
export function parseV06SshdCgroup(raw: string): Pick<V06SshSystemdSession, "unit" | "cgroup"> | null {
  // cgroup v2: "0::/system.slice/runx-ssh@...service" (or nested slice).
  // An operator may choose another slice but must still prove exact unit.
  const lines = raw.split("\n").filter(Boolean);
  if (lines.length !== 1 || !lines[0]?.startsWith("0::/")) return null;
  const path = lines[0].slice(3);
  if (path.includes("..") || !path.startsWith("/") || /[\u0000-\u001f\u007f]/.test(path))
    return null;
  const unit = path.split("/").at(-1) ?? "";
  return parseV06SystemdSshUnit(unit) === unit
    ? { unit, cgroup: path } : null;
}
export interface V06SshSessionFencingPorts {
  /** Current per-Gateway server-side grant read. Must not be cached. */
  readGrant(id: string): Promise<V06SshAccessGrant | null>;
  /** Fresh Agent/Lease/owner/principal/key policy, not from ssh request. */
  isStillAdmitted(grant: V06SshAccessGrant): Promise<boolean>;
  /** Host attested actual systemd connection, never a caller-supplied PID. */
  attestUnit(session: V06SshSystemdSession): Promise<boolean>;
  /** Returns whether exact per-connection unit is still active. */
  unitAlive(unit: string): Promise<boolean>;
  /** Must only terminate this exact systemd service's cgroup. */
  terminateUnit(unit: string): Promise<"TERMINATED" | "ALREADY_GONE" | "UNKNOWN">;
  now: () => string;
}

/**
 * Register observed authorization against an OS-attested connection. One
 * unit may be mapped to only one grant; many units may use one current grant.
 * No binding is created when CP or OS attestation is unavailable.
 */
export function createV06SshSessionFencer(ports: V06SshSessionFencingPorts) {
  const units = new Map<string, {
    session: V06SshSystemdSession; grant_id: string;
    grant_revision: number; grant_key: string;
    grant: V06SshAccessGrant;
  }>();
  async function stillCurrent(grant: V06SshAccessGrant): Promise<boolean> {
    if (grant.state !== "ACTIVE" || !Number.isFinite(Date.parse(ports.now())) ||
        Date.parse(ports.now()) >= Date.parse(grant.expires_at)) return false;
    // First await the live owner/Lease/principal policy. Re-read CP grant
    // *after* those asynchronous checks to fence a revoke that races them.
    // One final CP read, no duplicate fetch on either bind or sweep.
    if (!(await ports.isStillAdmitted(grant))) return false;
    const fresh = await ports.readGrant(grant.grant_id);
    return fresh != null && fresh.state === "ACTIVE" &&
      fresh.revision === grant.revision &&
      fresh.client_gateway_key_fingerprint === grant.client_gateway_key_fingerprint &&
      Number.isFinite(Date.parse(ports.now())) &&
      Date.parse(ports.now()) < Date.parse(fresh.expires_at);
  }
  async function kill(unit: string, grant_id: string): Promise<V06SshSessionFencingOutcome> {
    try {
      const bound = units.get(unit);
      if (bound == null) return { state: "ALREADY_GONE", unit, grant_id };
      // systemd reuses instance names after reconnect. Never kill a *new*
      // invocation that replaced an old, now-dead SSH connection.
      if (!(await ports.attestUnit(bound.session))) {
        if (!(await ports.unitAlive(unit))) {
          units.delete(unit);
          return { state: "ALREADY_GONE", unit, grant_id };
        }
        return { state: "UNKNOWN", unit, grant_id,
          reason: "bound OS invocation lost or replaced; cannot terminate safely" };
      }
      const status = await ports.terminateUnit(unit);
      if (status === "UNKNOWN") {
        return { state: "UNKNOWN", unit, grant_id, reason: "OS session termination unconfirmed" };
      }
      // Never declare terminated before the per-unit OS observer agrees.
      if (await ports.unitAlive(unit)) {
        return { state: "UNKNOWN", unit, grant_id, reason: "unit still active after kill" };
      }
      units.delete(unit);
      return { state: status === "ALREADY_GONE" ? "ALREADY_GONE" : "FENCED", unit, grant_id };
    } catch {
      return { state: "UNKNOWN", unit, grant_id, reason: "OS termination or observation unavailable" };
    }
  }
  return {
    async bind(rawGrant: unknown, session: V06SshSystemdSession):
      Promise<V06SshSessionBindingOutcome> {
      const parsed = V06SshAccessGrantSchema.safeParse(rawGrant);
      if (!parsed.success) return { state: "DENIED", reason: "invalid grant" };
      const g = parsed.data;
      if (parseV06SystemdSshUnit(session.unit) !== session.unit ||
          !session.cgroup.endsWith("/" + session.unit) ||
          session.cgroup.includes("..") || !session.cgroup.startsWith("/") ||
          !/^[0-9a-f]{32}$/.test(session.invocation_id)) {
        return { state: "DENIED", reason: "untrusted sshd unit identity" };
      }
      const existing = units.get(session.unit);
      if (existing != null && (existing.grant_id !== g.grant_id ||
          existing.grant_revision !== g.revision ||
          existing.session.cgroup !== session.cgroup ||
          existing.session.invocation_id !== session.invocation_id)) {
        return { state: "DENIED", reason: "systemd unit already bound to different grant" };
      }
      try {
        if (!(await ports.attestUnit(session)) || !(await ports.unitAlive(session.unit))) {
          return { state: "DENIED", reason: "OS unit not independently attested" };
        }
        if (!(await stillCurrent(g))) {
          return { state: "DENIED", reason: "grant or owner already stale" };
        }
        // No intervening admission effect or await after the first fresh CP
        // read; a second identical read adds latency but cannot fence a
        // revoke that races the subsequent synchronous map binding.
      } catch {
        return { state: "UNAVAILABLE", reason: "OS or CP authority unavailable" };
      }
      units.set(session.unit, {
        session, grant_id: g.grant_id, grant_revision: g.revision,
        grant_key: g.client_gateway_key_fingerprint, grant: g,
      });
      return { state: "BOUND", unit: session.unit, grant_id: g.grant_id };
    },
    /** Call when one Grant is revoked, expired or owner/Lease epoch changes. */
    async fenceGrant(grantId: string): Promise<V06SshSessionFencingOutcome[]> {
      const results: V06SshSessionFencingOutcome[] = [];
      for (const [unit, binding] of units) {
        if (binding.grant_id === grantId) results.push(await kill(unit, grantId));
      }
      return results;
    },
    /** Periodic fail-closed watchdog: CP outage makes every bound grant stale. */
    async sweep(): Promise<V06SshSessionFencingOutcome[]> {
      const results: V06SshSessionFencingOutcome[] = [];
      for (const [unit, binding] of units) {
        try {
          // Retained Grant is only a comparison snapshot, never an authority.
          // Recheck live policy then one final durable CP grant revision.
          if (await stillCurrent(binding.grant)) continue;
        } catch { /* CP outage: do not leave existing sessions authorized. */ }
        results.push(await kill(unit, binding.grant_id));
      }
      return results;
    },
    /** Restart without a persistent mapping is NOT success: caller must
     * enumerate and kill unmanaged runx-ssh@*.service instances first. */
    knownUnitCount(): number { return units.size; },
  };
}
