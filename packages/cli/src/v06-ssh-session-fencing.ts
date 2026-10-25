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
  /** Bookkeeping hook: EVERY kill verdict (from sweep, drain, explicit
   * fence or the bind-time post-set refusal) is reported here — the
   * watchdog child uses it to account cleanup-time kills in its receipt.
   * Must never throw. */
  onKill?(outcome: V06SshSessionFencingOutcome): void;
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
  }>();
  let lastSweepExamined = 0;
  const fresh = (): number => Date.parse(ports.now());
  /** Policy currentness for an ALREADY-FRESH grant row: expiry, state and
   * the owner/Lease/principal/key admission verdict — no second read. */
  async function freshGrantCurrent(freshGrant: V06SshAccessGrant): Promise<boolean> {
    if (freshGrant.state !== "ACTIVE" || !Number.isFinite(fresh()) ||
        fresh() >= Date.parse(freshGrant.expires_at)) return false;
    return ports.isStillAdmitted(freshGrant);
  }
  /** One fresh authoritative read per currentness checkpoint. */
  async function stillCurrent(grant: V06SshAccessGrant): Promise<boolean> {
    if (grant.state !== "ACTIVE" || !Number.isFinite(fresh()) ||
        fresh() >= Date.parse(grant.expires_at)) return false;
    const freshGrant = await ports.readGrant(grant.grant_id);
    if (freshGrant == null || freshGrant.revision !== grant.revision ||
        freshGrant.client_gateway_key_fingerprint !== grant.client_gateway_key_fingerprint)
      return false;
    return freshGrantCurrent(freshGrant);
  }
  async function killInner(unit: string, grant_id: string): Promise<V06SshSessionFencingOutcome> {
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
  /** Every kill, from every path (periodic sweep, cleanup drain, explicit
   * fence, or the bind-time post-set refusal), reports through onKill so
   * cleanup-time kills cannot escape the receipt. */
  async function kill(unit: string, grant_id: string): Promise<V06SshSessionFencingOutcome> {
    const outcome = await killInner(unit, grant_id);
    try { ports.onKill?.(outcome); } catch { /* bookkeeping never breaks fencing */ }
    return outcome;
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
        // Recheck after async OS/CP effects to narrow the revoke race.
        if (!(await stillCurrent(g))) {
          return { state: "DENIED", reason: "grant revoked during OS admission" };
        }
      } catch {
        return { state: "UNAVAILABLE", reason: "OS or CP authority unavailable" };
      }
      // Linearization guard, synchronous AFTER the async pre-checks: two
      // concurrent binds of different grants for one unit both pass the
      // pre-await existing check above (the map cannot change while they
      // await). Only a second synchronous recheck here preserves
      // one-unit/one-grant — the first bind to reach this point wins.
      const existingNow = units.get(session.unit);
      if (existingNow != null && (existingNow.grant_id !== g.grant_id ||
          existingNow.grant_revision !== g.revision ||
          existingNow.session.cgroup !== session.cgroup ||
          existingNow.session.invocation_id !== session.invocation_id)) {
        return { state: "DENIED", reason: "systemd unit already bound to different grant" };
      }
      units.set(session.unit, {
        session, grant_id: g.grant_id, grant_revision: g.revision,
        grant_key: g.client_gateway_key_fingerprint,
      });
      // Post-set currentness closes the revoke-vs-bind race: a revoke can
      // CAS and fence between the last pre-set check and this set, observe
      // no binding (ALREADY_GONE) and leave this bind to admit a revoked
      // grant. A revoke committing AFTER this check sees the binding in the
      // map and fences it; one committing before (or an owner/lease drift
      // nobody fenced) fails this check — and the refusal MUST be physical:
      // deleting the binding would orphan a live, never-admitted session
      // from every future sweep. Fence the exact bound invocation through
      // the same verified kill used everywhere else.
      let postSetCurrent = false;
      try {
        postSetCurrent = await stillCurrent(g);
      } catch {
        postSetCurrent = false; // CP authority error is not currentness
      }
      if (!postSetCurrent) {
        const outcome = await kill(session.unit, g.grant_id);
        if (outcome.state === "UNKNOWN") {
          // The fence is unconfirmed: KEEP the binding so a later sweep or
          // drain retries the kill, and report the truth — never a silent
          // unmap, never BOUND.
          return { state: "UNAVAILABLE",
            reason: "post-admission revocation unconfirmed" };
        }
        return { state: "DENIED", reason: "grant revoked during admission" };
      }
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
    /** Periodic fail-closed watchdog sweep: CP outage makes every bound
     * grant stale. Bounded: at most `batchLimit` bound units are examined
     * per call, each with exactly ONE fresh authoritative read. Round-robin:
     * examined entries rotate to the Map tail (only while the SAME binding
     * object is still present), so a permanently CURRENT head window can
     * never starve tail units — expiry, key withdrawal and owner drift for
     * the tail are enforced within ceil(size/limit) ticks. */
    async sweep(batchLimit?: number): Promise<V06SshSessionFencingOutcome[]> {
      const results: V06SshSessionFencingOutcome[] = [];
      const limit = batchLimit == null
        ? Number.POSITIVE_INFINITY
        : Math.max(0, Math.floor(batchLimit));
      const examined: Array<[string, {
        session: V06SshSystemdSession; grant_id: string;
        grant_revision: number; grant_key: string;
      }]> = [];
      let count = 0;
      for (const [unit, binding] of units) {
        if (count >= limit) break;
        count += 1;
        examined.push([unit, binding]);
        try {
          const freshGrant = await ports.readGrant(binding.grant_id);
          if (freshGrant != null &&
              freshGrant.revision === binding.grant_revision &&
              freshGrant.client_gateway_key_fingerprint === binding.grant_key &&
              await freshGrantCurrent(freshGrant)) continue;
        } catch { /* CP outage: do not leave existing sessions authorized. */ }
        results.push(await kill(unit, binding.grant_id));
      }
      lastSweepExamined = count;
      // Rotate the examined window to the tail for the next tick. Identity
      // check: a binding replaced concurrently must not be reordered.
      for (const [unit, binding] of examined) {
        if (units.get(unit) === binding) {
          units.delete(unit);
          units.set(unit, binding);
        }
      }
      return results;
    },
    /** Shutdown/parent-loss drain: fence EVERY bound unit UNCONDITIONALLY.
     * Unlike sweep(), no CP currentness read is consulted: during a
     * controlled stop the parent CP is still alive and would vouch for its
     * own sessions, and on parent loss no grant is provable at all — in both
     * cases a guard that asked the CP could keep its sessions alive. Bounded
     * like the sweep; an UNKNOWN outcome keeps its binding (the next drain
     * round re-tries it and the receipt reports it as remaining_bound). */
    async drainBindings(batchLimit?: number): Promise<V06SshSessionFencingOutcome[]> {
      const results: V06SshSessionFencingOutcome[] = [];
      const limit = batchLimit == null
        ? Number.POSITIVE_INFINITY
        : Math.max(0, Math.floor(batchLimit));
      let examined = 0;
      for (const [unit, binding] of units) {
        if (examined >= limit) break;
        examined += 1;
        results.push(await kill(unit, binding.grant_id));
      }
      return results;
    },
    /** Restart without a persistent mapping is NOT success: caller must
     * enumerate and kill unmanaged runx-ssh@*.service instances first. */
    knownUnitCount(): number { return units.size; },
    /** Telemetry: how many bound units the most recent sweep actually
     * examined (the bounded count, not the map size). */
    lastSweepExamined(): number { return lastSweepExamined; },
  };
}

// ---------------------------------------------------------------------------
// Bounded independent sweep watchdog (T07).
//
// The watchdog OWNS its own timer chain: it keeps firing on a fixed clamped
// interval even while the Control Plane is crashing, restarting or refusing
// reads (every tick fails closed through fencer.sweep), and it is never
// driven by request traffic or callbacks. Interval and batch are clamped so
// a misbehaving operator value can neither spin the loop nor starve it.
// ---------------------------------------------------------------------------

export const V06_SSH_SWEEP_MIN_INTERVAL_MS = 200;
export const V06_SSH_SWEEP_MAX_INTERVAL_MS = 3_600_000;
export const V06_SSH_SWEEP_MIN_BATCH = 1;
export const V06_SSH_SWEEP_MAX_BATCH = 256;
export const V06_SSH_SWEEP_DEFAULT_INTERVAL_MS = 30_000;
export const V06_SSH_SWEEP_DEFAULT_BATCH = 64;

export type V06SshSweepTickEvent =
  | { state: "SWEPT"; fenced: number; units_examined_bounded: number }
  | { state: "ERROR"; reason: string };

export interface V06SshSweepWatchdogHandle {
  /** True from start until stop(); a CP outage never flips it. */
  running(): boolean;
  ticks(): number;
  stop(): Promise<void>;
}

export function startV06SshSweepWatchdog(input: {
  fencer: Pick<ReturnType<typeof createV06SshSessionFencer>, "sweep"> & {
    knownUnitCount?: () => number;
    /** Honest bounded-examined telemetry from the real fencer. */
    lastSweepExamined?: () => number;
  };
  intervalMs?: number;
  batchLimit?: number;
  onTick?: (event: V06SshSweepTickEvent) => void;
  /** Injectable timer seam for deterministic tests; production uses the
   * real event loop with an unref'd timer so the watchdog never wedges
   * process shutdown by itself. */
  schedule?: (fn: () => void | Promise<void>, ms: number) => unknown;
  cancel?: (timer: unknown) => void;
}): V06SshSweepWatchdogHandle {
  const interval = Math.floor(Math.min(
    Math.max(input.intervalMs ?? V06_SSH_SWEEP_DEFAULT_INTERVAL_MS, V06_SSH_SWEEP_MIN_INTERVAL_MS),
    V06_SSH_SWEEP_MAX_INTERVAL_MS,
  ));
  const batch = Math.floor(Math.min(
    Math.max(input.batchLimit ?? V06_SSH_SWEEP_DEFAULT_BATCH, V06_SSH_SWEEP_MIN_BATCH),
    V06_SSH_SWEEP_MAX_BATCH,
  ));
  const schedule = input.schedule ?? ((fn, ms) => {
    const timer = setTimeout(() => { void fn(); }, ms);
    timer.unref?.();
    return timer;
  });
  const cancel = input.cancel ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let stopped = false;
  let timer: unknown = null;
  let inFlight: Promise<void> | null = null;
  let ticks = 0;

  function arm(): void {
    if (stopped) return;
    timer = schedule(tick, interval);
  }
  async function tick(): Promise<void> {
    timer = null;
    if (stopped) return;
    const run = (async () => {
      try {
        const outcomes = await input.fencer.sweep(batch);
        ticks += 1;
        input.onTick?.({
          state: "SWEPT", fenced: outcomes.length,
          units_examined_bounded: input.fencer.lastSweepExamined?.() ?? outcomes.length,
        });
      } catch (error) {
        // An exploding tick must not silence the watchdog: report, rearm.
        ticks += 1;
        input.onTick?.({
          state: "ERROR",
          reason: error instanceof Error ? error.message : String(error),
        });
      } finally {
        inFlight = null;
      }
      arm();
    })();
    inFlight = run;
    await run;
  }
  arm();
  return {
    running(): boolean { return !stopped; },
    ticks(): number { return ticks; },
    async stop(): Promise<void> {
      stopped = true;
      if (timer != null) { cancel(timer); timer = null; }
      while (inFlight != null) {
        const wait = inFlight;
        try { await wait; } catch { /* surfaced via onTick already */ }
        if (inFlight === wait) break;
      }
    },
  };
}
