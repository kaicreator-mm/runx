import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeV06CleanupOutcomes, runV06SshWatchdogChild } from "../src/v06-ssh-watchdog-child.ts";
import { V06_SSH_WATCHDOG_LOCK_FILE, V06_SSH_WATCHDOG_RECEIPT_FILE } from "../src/v06-ssh-watchdog-child-protocol.ts";
import type { V06SshWatchdogOsDriver } from "../src/v06-ssh-watchdog-child.ts";
import type { V06SshAccessGrant } from "@ecf/contracts";

const fp = (c: string) => "SHA256:" + c.repeat(43);
const grant: V06SshAccessGrant = {
  grant_id: "grant-a", effective_tenant: "tenant-a",
  deployment_id: "deployment-a", principal_ref: "user-a",
  instance_id: "instance-a", owner_id: "owner-a", generation: 2,
  lease_id: "lease-a", epoch: 4, agent_incarnation_id: "inc-a",
  gateway_id: "gateway-a", gateway_key_fingerprint: fp("a"),
  client_gateway_key_fingerprint: fp("b"),
  target_private_ip: "10.20.0.15", target_ssh_port: 22,
  target_host_key_fingerprint: fp("c"),
  // The child reads the REAL clock: the grant must be live right now.
  issued_at: new Date(Date.now() - 60_000).toISOString(),
  expires_at: new Date(Date.now() + 300_000).toISOString(),
  state: "ACTIVE", revision: 1,
};
const unitSession = (n: string) => ({
  unit: "runx-ssh@" + n + ".service",
  cgroup: "/system.slice/runx-ssh@" + n + ".service",
  invocation_id: (n === "victim" ? "a" : "b").repeat(32),
});

type UnitState = { alive: boolean; invocation_id: string };

function fakeIo(autoPing = true) {
  const listeners: Array<(m: unknown) => void> = [];
  let onDisconnectCb: (() => void) | null = null;
  const sent: Array<Record<string, unknown>> = [];
  let pingTimer: NodeJS.Timeout | null = null;
  return {
    sent,
    send(message: unknown): void { sent.push(message as Record<string, unknown>); },
    onMessage(listener: (m: unknown) => void): void { listeners.push(listener); },
    onDisconnect(cb: () => void): void { onDisconnectCb = cb; },
    // A faithful parent keeps its heartbeat alive after the handshake.
    deliver(message: unknown): void {
      for (const l of listeners) l(message);
      if (autoPing && (message as { t?: string })?.t === "hello" && pingTimer == null) {
        pingTimer = setInterval(() => {
          for (const l of listeners) l({ t: "ping" });
        }, 100);
      }
    },
    disconnect(): void { onDisconnectCb?.(); },
    close(): void { if (pingTimer != null) { clearInterval(pingTimer); pingTimer = null; } },
  };
}

async function pump(io: ReturnType<typeof fakeIo>, authority: {
  readGrant(id: string): unknown;
  admit(fingerprint: string): Promise<boolean>;
}): Promise<void> {
  // Keep answering each NEW CP read until the channel stays quiet: every
  // answer lets the child progress to its next checkpoint read.
  const answered = new Set<number>();
  let quiet = 0;
  for (let round = 0; round < 200 && quiet < 3; round++) {
    const unread = io.sent.find((m) => m.t === "cp-read" && typeof m.id === "number" &&
      !answered.has(m.id as number));
    if (unread == null) {
      quiet += 1;
      await new Promise((r) => setTimeout(r, 10));
      continue;
    }
    quiet = 0;
    const m = unread as { id: number; kind: string; key: string };
    answered.add(m.id);
    try {
      const value = m.kind === "readGrant"
        ? authority.readGrant(m.key)
        : await authority.admit(m.key);
      io.deliver({ t: "cp-read:res", id: m.id, ok: true, value });
    } catch {
      io.deliver({ t: "cp-read:res", id: m.id, ok: false });
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

function fakeDriver(state: Map<string, UnitState>) {
  return {
    async attestUnit(s: { unit: string; invocation_id: string }): Promise<boolean> {
      const u = state.get(s.unit);
      return u != null && u.alive && u.invocation_id === s.invocation_id;
    },
    async unitAlive(unit: string): Promise<boolean> {
      return state.get(unit)?.alive === true;
    },
    async terminateUnit(unit: string): Promise<"TERMINATED" | "ALREADY_GONE" | "UNKNOWN"> {
      const u = state.get(unit);
      if (u == null || !u.alive) return "ALREADY_GONE";
      u.alive = false;
      return "TERMINATED";
    },
  };
}

async function rig(overrides: Record<string, unknown> = {},
                   driverLoader?: () => Promise<V06SshWatchdogOsDriver>) {
  const dir = mkdtempSync(join(tmpdir(), "runx-wd-child-"));
  const state = new Map<string, UnitState>([
    ["runx-ssh@victim.service", { alive: true, invocation_id: "a".repeat(32) }],
    ["runx-ssh@bystander.service", { alive: true, invocation_id: "b".repeat(32) }],
  ]);
  const io = fakeIo(overrides.auto_ping !== false);
  delete overrides.auto_ping;
  const options = {
    run_id: "wd-test-1",
    run_dir: dir,
    heartbeat_ms: 250,
    request_timeout_ms: 800,
    sweep_interval_ms: 200,
    sweep_batch_limit: 8,
    driver_module_path: join(dir, "no-driver.mjs"),
    ...overrides,
  };
  const run = runV06SshWatchdogChild(options, io,
    driverLoader ?? (async () => fakeDriver(state)));
  // Let the child finish its synchronous setup (driver load, listener
  // registration) before the test starts delivering IPC messages.
  await new Promise((r) => setTimeout(r, 30));
  return {
    dir, state, io, options, run,
    authority: {
      readGrant: (id: string) => (id === grant.grant_id ? grant : null),
      admit: async () => true,
    },
    lockPath: join(dir, V06_SSH_WATCHDOG_LOCK_FILE),
    receiptPath: join(dir, V06_SSH_WATCHDOG_RECEIPT_FILE),
    close(): void { io.close(); },
  };
}

async function waitFor<T>(probe: () => T | null | undefined, deadlineMs: number): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const found = probe();
    if (found != null) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("condition not reached in time");
}

describe("cleanup outcome merging (T07 R6)", () => {
  it("keeps one conservative verdict per unit with UNKNOWN dominating any success", () => {
    const fenced = { state: "FENCED" as const, unit: "runx-ssh@victim.service", grant_id: "g" };
    const unknown = { state: "UNKNOWN" as const, unit: "runx-ssh@victim.service",
      grant_id: "g", reason: "unconfirmed" };
    const gone = { state: "ALREADY_GONE" as const, unit: "runx-ssh@victim.service", grant_id: "g" };
    // A later UNKNOWN must not be hidden by an earlier success...
    expect(mergeV06CleanupOutcomes([fenced, unknown])).toEqual([unknown]);
    // ...nor an earlier UNKNOWN by a later success.
    expect(mergeV06CleanupOutcomes([unknown, fenced])).toEqual([unknown]);
    // Non-UNKNOWN verdicts are equivalent for the receipt: first wins.
    expect(mergeV06CleanupOutcomes([fenced, gone])).toEqual([fenced]);
    // Distinct units are preserved.
    const other = { state: "FENCED" as const, unit: "runx-ssh@two.service", grant_id: "g" };
    expect(mergeV06CleanupOutcomes([fenced, unknown, other]).map((o) => o.unit))
      .toEqual(["runx-ssh@victim.service", "runx-ssh@two.service"]);
  });
});

describe("independent OS watchdog child (T07)", () => {
  it("acknowledges the binding handoff, serves counts and stops gracefully", async () => {
    const x = await rig();
    try {
      x.io.deliver({ t: "hello", run_id: "wd-test-1" });
      const ready = await waitFor(() =>
        x.io.sent.find((m) => m.t === "ready") ?? null, 2000);
      expect(ready).toMatchObject({ t: "ready", run_id: "wd-test-1" });
      expect(x.io.sent.some((m) => m.t === "ready")).toBe(true);

      x.io.deliver({ t: "bind", id: 1, grant, session: unitSession("victim") });
      await pump(x.io, x.authority);
      const bindRes = await waitFor(() =>
        x.io.sent.find((m) => m.t === "bind:res") as
          { t: string; id: number; outcome: { state: string; grant_id?: string } } | null, 2000);
      expect(bindRes?.outcome).toMatchObject({ state: "BOUND", grant_id: "grant-a" });
      // The exact victim unit was attested/alive-checked through the driver.
      expect(x.state.get("runx-ssh@victim.service")?.alive).toBe(true);

      x.io.deliver({ t: "count", id: 2 });
      const count = await waitFor(() =>
        x.io.sent.find((m) => m.t === "count:res") as
          { t: string; n: number } | null, 2000);
      expect(count?.n).toBe(1);

      // Controlled stop: a stopping watchdog never leaves its guarded
      // session alive behind it — verified fence + receipt, then release.
      x.io.deliver({ t: "stop" });
      const stopped = await x.run;
      expect(stopped.reason).toBe("stopped");
      if (stopped.reason !== "stopped") throw new Error("unreachable");
      expect(stopped.exit_code).toBe(0);
      expect(stopped.receipt).toMatchObject({
        reason: "controlled-stop", verified_kills: 1, unconfirmed: 0,
        remaining_bound: 0,
      });
      expect(x.io.sent.some((m) => m.t === "stop:ack")).toBe(true);
      expect(x.state.get("runx-ssh@victim.service")?.alive).toBe(false);
      expect(x.state.get("runx-ssh@bystander.service")?.alive).toBe(true);
      expect(existsSync(x.lockPath)).toBe(false);
    } finally { x.close(); rmSync(x.dir, { recursive: true, force: true }); }
  });

  it("controlled stop fences EVERY bound unit even while the CP authority still admits it", async () => {
    // Discriminator for the shutdown drain: the parent stays alive and the
    // authority keeps returning ACTIVE + admitted. A cleanup that asked the
    // CP about currentness (the old sweep-based path) would keep the
    // sessions; the drain must fence them UNCONDITIONALLY.
    const x = await rig();
    try {
      x.state.set("runx-ssh@victim2.service", { alive: true, invocation_id: "b".repeat(32) });
      x.io.deliver({ t: "hello", run_id: "wd-test-1" });
      await waitFor(() => x.io.sent.find((m) => m.t === "ready") ?? null, 2000);
      x.io.deliver({ t: "bind", id: 1, grant, session: unitSession("victim") });
      await pump(x.io, x.authority);
      await waitFor(() =>
        x.io.sent.find((m) => m.t === "bind:res" &&
          (m.outcome as { state?: string })?.state === "BOUND") ?? null, 2000);
      x.io.deliver({ t: "bind", id: 2, grant, session: unitSession("victim2") });
      await pump(x.io, x.authority);
      await waitFor(() =>
        x.io.sent.find((m) => m.t === "bind:res" && m.id === 2 &&
          (m.outcome as { state?: string })?.state === "BOUND") ?? null, 2000);
      expect(x.state.get("runx-ssh@victim.service")?.alive).toBe(true);
      expect(x.state.get("runx-ssh@victim2.service")?.alive).toBe(true);

      x.io.deliver({ t: "stop" });
      const stopped = await x.run;
      expect(stopped.reason).toBe("stopped");
      if (stopped.reason !== "stopped") throw new Error("unreachable");
      expect(stopped.exit_code).toBe(0);
      // Authority never withdrew admission — the kills are the drain's own.
      expect(stopped.receipt).toMatchObject({
        reason: "controlled-stop", verified_kills: 2, unconfirmed: 0,
        remaining_bound: 0,
      });
      expect(stopped.receipt?.units).toEqual([
        { unit: "runx-ssh@victim.service", grant_id: "grant-a", outcome: "FENCED", verified: true },
        { unit: "runx-ssh@victim2.service", grant_id: "grant-a", outcome: "FENCED", verified: true },
      ]);
      expect(x.state.get("runx-ssh@victim.service")?.alive).toBe(false);
      expect(x.state.get("runx-ssh@victim2.service")?.alive).toBe(false);
      // The unrelated bystander was never bound and is untouched.
      expect(x.state.get("runx-ssh@bystander.service")?.alive).toBe(true);
      expect(existsSync(x.lockPath)).toBe(false);
    } finally { x.close(); rmSync(x.dir, { recursive: true, force: true }); }
  });

  it("fails a binding closed when the CP authority refuses or is silent", async () => {
    const x = await rig();
    try {
      x.io.deliver({ t: "hello", run_id: "wd-test-1" });
      await waitFor(() => x.io.sent.find((m) => m.t === "ready") ?? null, 2000);
      // Explicit authority refusal (ok:false) must never produce a BOUND session.
      x.io.deliver({ t: "bind", id: 1, grant, session: unitSession("victim") });
      pump(x.io, { readGrant: () => null, admit: async () => true });
      const refused = await waitFor(() =>
        x.io.sent.find((m) => m.t === "bind:res") as
          { outcome: { state: string; reason?: string } } | null, 2500);
      expect(refused?.outcome.state).not.toBe("BOUND");
      expect(x.state.get("runx-ssh@victim.service")?.alive).toBe(true);
      x.io.deliver({ t: "stop" });
      await x.run;

      // Total authority silence (IPC/CP outage): the bind times out fail-closed.
      const y = await rig();
      try {
        y.io.deliver({ t: "hello", run_id: "wd-test-1" });
        await waitFor(() => y.io.sent.find((m) => m.t === "ready") ?? null, 2000);
        y.io.deliver({ t: "bind", id: 1, grant, session: unitSession("victim") });
        const silent = await waitFor(() =>
          y.io.sent.find((m) => m.t === "bind:res") as
            { outcome: { state: string } } | null, 3000);
        expect(silent?.outcome.state).not.toBe("BOUND");
        y.io.deliver({ t: "stop" });
        await y.run;
      } finally { y.close(); rmSync(y.dir, { recursive: true, force: true }); }
    } finally { x.close(); rmSync(x.dir, { recursive: true, force: true }); }
  });

  it("on parent channel loss it fences EXACTLY its bound unit, verifies the kill and writes the receipt", async () => {
    const x = await rig();
    try {
      x.io.deliver({ t: "hello", run_id: "wd-test-1" });
      await waitFor(() => x.io.sent.find((m) => m.t === "ready") ?? null, 2000);
      x.io.deliver({ t: "bind", id: 1, grant, session: unitSession("victim") });
      await pump(x.io, x.authority);
      const boundAck = await waitFor(() =>
        x.io.sent.find((m) => m.t === "bind:res" &&
          (m.outcome as { state?: string })?.state === "BOUND") ?? null, 2000);
      expect(boundAck).not.toBeNull();

      x.io.disconnect();
      const result = await x.run;
      expect(result.reason).toBe("parent-lost");
      if (result.reason !== "parent-lost") throw new Error("unreachable");
      expect(result.exit_code).toBe(0);
      expect(result.receipt).toMatchObject({
        schema: "runx/v06-ssh-watchdog-receipt/v1",
        run_id: "wd-test-1",
        reason: "ipc-lost",
        verified_kills: 1,
        unconfirmed: 0,
        remaining_bound: 0,
      });
      expect(result.receipt?.units).toEqual([{
        unit: "runx-ssh@victim.service", grant_id: "grant-a",
        outcome: "FENCED", verified: true,
      }]);
      // The receipt on disk is the proof that outlives the child process.
      const persisted = JSON.parse(readFileSync(x.receiptPath, "utf8")) as
        { verified_kills: number; units: Array<{ unit: string }> };
      expect(persisted.verified_kills).toBe(1);
      expect(persisted.units[0]?.unit).toBe("runx-ssh@victim.service");
      // The bound victim is dead; the unrelated bystander was NEVER touched.
      expect(x.state.get("runx-ssh@victim.service")?.alive).toBe(false);
      expect(x.state.get("runx-ssh@bystander.service")?.alive).toBe(true);
      expect(existsSync(x.lockPath)).toBe(false);
    } finally { x.close(); rmSync(x.dir, { recursive: true, force: true }); }
  });

  it("treats a stale parent heartbeat like channel loss (fail closed)", async () => {
    const x = await rig({ heartbeat_ms: 250, auto_ping: false });
    try {
      x.io.deliver({ t: "hello", run_id: "wd-test-1" });
      await waitFor(() => x.io.sent.find((m) => m.t === "ready") ?? null, 2000);
      x.io.deliver({ t: "bind", id: 1, grant, session: unitSession("victim") });
      await pump(x.io, x.authority);
      const boundEarly = await waitFor(() =>
        x.io.sent.find((m) => m.t === "bind:res" &&
          (m.outcome as { state?: string })?.state === "BOUND") ?? null, 2000);
      expect(boundEarly).not.toBeNull();
      // No further pings: the heartbeat monitor must trigger the cleanup.
      const result = await x.run;
      expect(result.reason).toBe("parent-lost");
      if (result.reason !== "parent-lost") throw new Error("unreachable");
      expect(result.receipt?.reason).toBe("heartbeat-timeout");
      expect(x.state.get("runx-ssh@victim.service")?.alive).toBe(false);
      expect(x.state.get("runx-ssh@bystander.service")?.alive).toBe(true);
    } finally { x.close(); rmSync(x.dir, { recursive: true, force: true }); }
  }, 15_000);

  it("never runs a second watchdog for one run dir and takes over a stale lock", async () => {
    const x = await rig();
    try {
      // A live holder (this test process) blocks the second watchdog.
      writeFileSync(x.lockPath, JSON.stringify({ pid: process.pid, run_id: "other" }));
      const blocked = await runV06SshWatchdogChild(x.options, fakeIo(),
        async () => fakeDriver(x.state));
      expect(blocked).toMatchObject({ reason: "already-running", exit_code: 3 });
      expect(existsSync(x.lockPath)).toBe(true);

      // A provably dead holder is taken over.
      const dead = spawnSync(process.execPath, ["-e", ""]);
      rmSync(x.lockPath, { force: true });
      writeFileSync(x.lockPath, JSON.stringify({ pid: dead.pid ?? 999_999_999, run_id: "dead" }));
      const takeover = runV06SshWatchdogChild(x.options, x.io, async () => fakeDriver(x.state));
      await new Promise((r) => setTimeout(r, 30));
      x.io.deliver({ t: "hello", run_id: "wd-test-1" });
      await waitFor(() => x.io.sent.find((m) => m.t === "ready") ?? null, 2000);
      x.io.deliver({ t: "stop" });
      expect((await takeover).reason).toBe("stopped");
    } finally { x.close(); rmSync(x.dir, { recursive: true, force: true }); }
  });

  it("fails a new bind closed once cleanup has started", async () => {
    const x = await rig();
    try {
      x.io.deliver({ t: "hello", run_id: "wd-test-1" });
      await waitFor(() => x.io.sent.find((m) => m.t === "ready") ?? null, 2000);
      const stopping = x.run;
      // Deliver a bind while the controlled cleanup is in flight: it must
      // fail closed immediately and never fence the never-bound unit.
      x.state.set("runx-ssh@late.service", { alive: true, invocation_id: "b".repeat(32) });
      x.io.deliver({ t: "stop" });
      x.io.deliver({ t: "bind", id: 9, grant, session: unitSession("late") });
      const res = await waitFor(() =>
        x.io.sent.find((m) => m.t === "bind:res" && m.id === 9) ?? null, 2000);
      expect(res).toMatchObject({
        t: "bind:res", id: 9,
        outcome: { state: "UNAVAILABLE", reason: "watchdog cleanup in progress" },
      });
      const stopped = await stopping;
      expect(stopped.reason).toBe("stopped");
      if (stopped.reason !== "stopped") throw new Error("unreachable");
      expect(stopped.receipt).toMatchObject({ verified_kills: 0, remaining_bound: 0 });
      expect(x.state.get("runx-ssh@late.service")?.alive).toBe(true);
      expect(existsSync(x.lockPath)).toBe(false);
    } finally { x.close(); rmSync(x.dir, { recursive: true, force: true }); }
  });

  it("cleanup starting while a bind is in flight fails the bind closed and the drain still fences the landed binding", async () => {
    const x = await rig();
    let stopLoop = false;
    try {
      x.io.deliver({ t: "hello", run_id: "wd-test-1" });
      await waitFor(() => x.io.sent.find((m) => m.t === "ready") ?? null, 2000);

      // Answer CP reads automatically, but hold the bind's POST-SET
      // readGrant (the 3rd read): by then the fencer has already recorded
      // the binding, so the interleaving exercises "cleanup wins while the
      // admission is awaited". The held read is never answered: cleanup's
      // failAllCpPending rejects it closed.
      const answered = new Set<number>();
      let readGrants = 0;
      let heldDone: (() => void) | null = null;
      const held = new Promise<void>((r) => { heldDone = r; });
      const answerLoop = (async () => {
        for (let round = 0; round < 600 && !stopLoop; round++) {
          for (const m of x.io.sent) {
            if (m.t !== "cp-read" || answered.has(m.id as number)) continue;
            if (m.kind === "readGrant") {
              readGrants += 1;
              if (readGrants === 3) {
                answered.add(m.id as number);
                heldDone!();
                continue; // hold forever; cleanup rejects it
              }
            }
            answered.add(m.id as number);
            x.io.deliver({
              t: "cp-read:res", id: m.id, ok: true,
              value: m.kind === "readGrant" ? x.authority.readGrant(String(m.key)) : true,
            });
          }
          await new Promise((r) => setTimeout(r, 5));
        }
      })();
      x.io.deliver({ t: "bind", id: 1, grant, session: unitSession("victim") });
      await held;

      // Cleanup wins the race while the bind's post-set check is parked.
      x.io.deliver({ t: "stop" });
      const stopped = await x.run;
      expect(stopped.reason).toBe("stopped");
      if (stopped.reason !== "stopped") throw new Error("unreachable");
      // The landed binding was fenced by the drain and is receipted.
      expect(stopped.receipt).toMatchObject({
        reason: "controlled-stop", verified_kills: 1, unconfirmed: 0, remaining_bound: 0,
      });
      expect(stopped.receipt?.units).toEqual([{
        unit: "runx-ssh@victim.service", grant_id: "grant-a",
        outcome: "FENCED", verified: true,
      }]);
      // The in-flight admission fails closed — never BOUND — even though
      // its fencer work had already landed.
      await waitFor(() => x.io.sent.find((m) => m.t === "bind:res") ?? null, 2000);
      const bindRes = x.io.sent.find((m) => m.t === "bind:res") as
        { outcome: { state: string } };
      expect(bindRes.outcome.state).not.toBe("BOUND");
      expect(x.state.get("runx-ssh@victim.service")?.alive).toBe(false);
      expect(x.state.get("runx-ssh@bystander.service")?.alive).toBe(true);
      // Receipt is published tmp+rename: no torn tmp file remains, and the
      // lock was released.
      expect(existsSync(x.receiptPath + ".tmp")).toBe(false);
      expect(existsSync(x.lockPath)).toBe(false);
    } finally {
      stopLoop = true;
      x.close();
      rmSync(x.dir, { recursive: true, force: true });
    }
  });

  it("lock release never unlinks a replacement holder's lock", async () => {    const x = await rig();
    try {
      x.io.deliver({ t: "hello", run_id: "wd-test-1" });
      await waitFor(() => x.io.sent.find((m) => m.t === "ready") ?? null, 2000);
      // A replacement watchdog takes over: it removes the stale lock file
      // and writes its OWN record before this child releases.
      writeFileSync(x.lockPath, JSON.stringify({
        pid: 424_242, run_id: "replacement", started_at: new Date().toISOString(),
      }));
      x.io.deliver({ t: "stop" });
      const stopped = await x.run;
      expect(stopped.reason).toBe("stopped");
      // The replacement's lock survived this child's release.
      expect(existsSync(x.lockPath)).toBe(true);
      expect(JSON.parse(readFileSync(x.lockPath, "utf8")))
        .toMatchObject({ pid: 424_242, run_id: "replacement" });
    } finally {
      rmSync(x.lockPath, { force: true });
      x.close();
      rmSync(x.dir, { recursive: true, force: true });
    }
  });

  it("awaits a slow in-flight admission during cleanup and fences its landed binding into the receipt", async () => {
    // The bind's FIRST driver attestation is slow; everything else fast.
    let stateRef: Map<string, UnitState> | null = null;
    const x = await rig({}, async () => {
      let attests = 0;
      return {
        async attestUnit(s: { unit: string; invocation_id: string }) {
          attests += 1;
          if (attests === 1) await new Promise((r) => setTimeout(r, 700));
          const u = stateRef!.get(s.unit);
          return u != null && u.alive && u.invocation_id === s.invocation_id;
        },
        async unitAlive(u: string) { return stateRef!.get(u)?.alive === true; },
        async terminateUnit(u: string) {
          const un = stateRef!.get(u);
          if (un == null || !un.alive) return "ALREADY_GONE" as const;
          un.alive = false;
          return "TERMINATED" as const;
        },
      };
    });
    stateRef = x.state;
    let stopLoop = false;
    try {
      x.io.deliver({ t: "hello", run_id: "wd-test-1" });
      await waitFor(() => x.io.sent.find((m) => m.t === "ready") ?? null, 2000);
      const answered = new Set<number>();
      const answerLoop = (async () => {
        for (let round = 0; round < 900 && !stopLoop; round++) {
          for (const m of x.io.sent) {
            if (m.t !== "cp-read" || answered.has(m.id as number)) continue;
            answered.add(m.id as number);
            x.io.deliver({
              t: "cp-read:res", id: m.id, ok: true,
              value: m.kind === "readGrant" ? x.authority.readGrant(String(m.key)) : true,
            });
          }
          await new Promise((r) => setTimeout(r, 5));
        }
      })();
      // Bind starts; it parks in the slow attestation (700ms).
      x.io.deliver({ t: "bind", id: 1, grant, session: unitSession("victim") });
      await new Promise((r) => setTimeout(r, 150));
      x.io.deliver({ t: "stop" });
      const stopped = await x.run;
      expect(stopped.reason).toBe("stopped");
      if (stopped.reason !== "stopped") throw new Error("unreachable");
      // The admission landed DURING the bounded wait; the drain fenced it
      // and the receipt is complete (never remaining_bound=0 with a live
      // landed binding hiding behind the deadline).
      expect(stopped.receipt).toMatchObject({
        reason: "controlled-stop", verified_kills: 1, unconfirmed: 0, remaining_bound: 0,
      });
      await waitFor(() => x.io.sent.find((m) => m.t === "bind:res") ?? null, 3000);
      expect((x.io.sent.find((m) => m.t === "bind:res") as { outcome: { state: string } })
        .outcome.state).not.toBe("BOUND");
      expect(x.state.get("runx-ssh@victim.service")?.alive).toBe(false);
      stopLoop = true;
      await answerLoop;
    } finally {
      stopLoop = true;
      x.close();
      rmSync(x.dir, { recursive: true, force: true });
    }
  });

  it("reports an admission that outlasts the bounded wait truthfully: nonzero exit, unconfirmed, remaining_bound > 0, never BOUND", async () => {
    let stateRef: Map<string, UnitState> | null = null;
    const x = await rig({ request_timeout_ms: 250 }, async () => {
      let attests = 0;
      return {
        async attestUnit(s: { unit: string; invocation_id: string }) {
          attests += 1;
          if (attests === 1) await new Promise((r) => setTimeout(r, 3_500));
          const u = stateRef!.get(s.unit);
          return u != null && u.alive && u.invocation_id === s.invocation_id;
        },
        async unitAlive(u: string) { return stateRef!.get(u)?.alive === true; },
        async terminateUnit(u: string) {
          const un = stateRef!.get(u);
          if (un == null || !un.alive) return "ALREADY_GONE" as const;
          un.alive = false;
          return "TERMINATED" as const;
        },
      };
    });
    stateRef = x.state;
    let stopLoop = false;
    try {
      x.io.deliver({ t: "hello", run_id: "wd-test-1" });
      await waitFor(() => x.io.sent.find((m) => m.t === "ready") ?? null, 2000);
      const answered = new Set<number>();
      const answerLoop = (async () => {
        for (let round = 0; round < 1_200 && !stopLoop; round++) {
          for (const m of x.io.sent) {
            if (m.t !== "cp-read" || answered.has(m.id as number)) continue;
            answered.add(m.id as number);
            x.io.deliver({
              t: "cp-read:res", id: m.id, ok: true,
              value: m.kind === "readGrant" ? x.authority.readGrant(String(m.key)) : true,
            });
          }
          await new Promise((r) => setTimeout(r, 5));
        }
      })();
      x.io.deliver({ t: "bind", id: 1, grant, session: unitSession("victim") });
      await new Promise((r) => setTimeout(r, 100));
      x.io.deliver({ t: "stop" });
      const stopped = await x.run;
      expect(stopped.reason).toBe("stopped");
      if (stopped.reason !== "stopped") throw new Error("unreachable");
      // Bounded wait = max(6x250, 2000) = 2000ms << 3500ms attest: the
      // admission is unresolved — the receipt must NOT claim completion.
      expect(stopped.exit_code).toBe(1);
      expect(stopped.receipt).toMatchObject({ unconfirmed: 1, remaining_bound: 1 });
      // The late admission still never reports BOUND.
      await new Promise((r) => setTimeout(r, 4_000));
      const bindRes = x.io.sent.find((m) => m.t === "bind:res") as
        { outcome: { state: string } } | undefined;
      expect(bindRes === undefined || bindRes.outcome.state !== "BOUND").toBe(true);
      stopLoop = true;
      await answerLoop;
    } finally {
      stopLoop = true;
      x.close();
      rmSync(x.dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("ignores a hello from a different run id (stale-generation parent) and exits without ready", async () => {
    const x = await rig({ request_timeout_ms: 400 });
    try {
      // A cross-process restart overwrote the constant-name options file
      // between fork and read: this child's options belong to generation
      // "wd-test-1"; a hello from any other run id must never ready.
      x.io.deliver({ t: "hello", run_id: "other-generation" });
      await new Promise((r) => setTimeout(r, 150));
      expect(x.io.sent.some((m) => m.t === "ready")).toBe(false);
      const result = await x.run;
      expect(result).toMatchObject({ reason: "no-hello", exit_code: 0 });
      expect(existsSync(x.lockPath)).toBe(false);
      expect(existsSync(x.receiptPath)).toBe(false);
      // A correct-generation hello would still have worked (fresh rig).
      const y = await rig({ request_timeout_ms: 400 });
      try {
        y.io.deliver({ t: "hello", run_id: "wd-test-1" });
        await waitFor(() => y.io.sent.find((m) => m.t === "ready") ?? null, 2000);
        y.io.deliver({ t: "stop" });
        expect((await y.run).reason).toBe("stopped");
      } finally { y.close(); rmSync(y.dir, { recursive: true, force: true }); }
    } finally { x.close(); rmSync(x.dir, { recursive: true, force: true }); }
  });

  it("exits quietly when the parent never says hello (nothing is guarded)", async () => {
    const x = await rig({ request_timeout_ms: 250 });
    try {
      expect((await x.run)).toMatchObject({ reason: "no-hello", exit_code: 0 });
      expect(existsSync(x.lockPath)).toBe(false);
      expect(existsSync(x.receiptPath)).toBe(false);
    } finally { x.close(); rmSync(x.dir, { recursive: true, force: true }); }
  });
});
