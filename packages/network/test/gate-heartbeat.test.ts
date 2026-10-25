/**
 * T11 (#614) — GateHeartbeat atomic-publish oracles (the T08 #611 follow-up).
 *
 * The cross-process heartbeat file must be published ATOMICALLY: a
 * same-directory UNIQUE temp file + rename, with the path and value passed
 * as positional argv parameters (no shell interpolation). These oracles pin:
 *
 *   1. EXACT ARGV — the publish command shape; tmp is unique per refresh and
 *      derived from the destination; no path/value ever appears in the shell
 *      script text (injection surface stays zero, even for hostile paths).
 *   2. CONCURRENT WRITERS — N interleaved refreshes (two GateHeartbeat
 *      instances sharing one path) use N DISTINCT temp names; every rename
 *      publishes; the destination only ever holds a COMPLETE seconds value.
 *   3. FAILURE INJECTION — a failed rename publishes NOTHING (no fresh
 *      heartbeat), invalidates freshness (age STALE), removes the orphaned
 *      UNIQUE temp best-effort and returns false; a failed publish never
 *      claims a clean heartbeat.
 *   4. WITHDRAW stays fail-closed: the destination file is removed and the
 *      age goes (and stays) STALE.
 */
import { describe, expect, it } from "vitest";
import { GateHeartbeat } from "../src/gate-heartbeat.ts";
import type { GateExecResult, GateExecutor } from "../src/gate-runtime.ts";
import { FakeKernel } from "./helpers/fake-kernel.ts";

const PUBLISH_SCRIPT = 'printf %s "$3" > "$1" && mv -f -- "$1" "$2"';
const RM_SCRIPT = 'rm -f -- "$1"';

/** FakeKernel + a recording executor facade (records every argv verbatim). */
function recording(kernel: FakeKernel): { executor: GateExecutor; execArgv: string[][] } {
  const execArgv: string[][] = [];
  const executor: GateExecutor = {
    exec(argv, opts) {
      execArgv.push([...argv]);
      return kernel.exec(argv, opts);
    },
  };
  return { executor, execArgv };
}

describe("GateHeartbeat atomic publish (T08 follow-up)", () => {
  it("publishes via the exact positional-argv shape with a unique same-directory tmp", async () => {
    const kernel = new FakeKernel();
    const { executor, execArgv } = recording(kernel);
    const hb = new GateHeartbeat({
      executor,
      heartbeatPath: "/run/ecf/heartbeat",
      readUptimeMs: async () => 123_456,
      execTimeoutMs: 1_000,
    });
    expect(await hb.refresh()).toBe(true);
    expect(await hb.refresh()).toBe(true);

    const publishes = execArgv.filter((a) => a[2] === PUBLISH_SCRIPT);
    expect(publishes.length).toBe(2);
    const tmp1 = publishes[0]?.[4];
    const dst1 = publishes[0]?.[5];
    const seconds1 = publishes[0]?.[6];
    const tmp2 = publishes[1]?.[4];
    expect(dst1).toBe("/run/ecf/heartbeat");
    expect(seconds1).toBe((123.456).toFixed(2));
    expect(tmp1).toMatch(/^\/run\/ecf\/heartbeat\.tmp-/);
    // UNIQUE per refresh — never one fixed shared .tmp name.
    expect(tmp1).not.toBe(tmp2);
    // The script text carries NO path or value (positional parameters only).
    expect(PUBLISH_SCRIPT).not.toContain("/run/ecf");
    expect(PUBLISH_SCRIPT).not.toContain("123");
    // The publish is atomically visible to the independent watchdog reader.
    expect(kernel.heartbeatFiles.get("/run/ecf/heartbeat")).toBe(seconds1);
  });

  it("hostile path/value characters travel verbatim in argv, never into the shell text", async () => {
    const kernel = new FakeKernel();
    const { executor, execArgv } = recording(kernel);
    const hostile = "/run/ecf/heart beat';touch /tmp/pwned;#'";
    const hb = new GateHeartbeat({
      executor,
      heartbeatPath: hostile,
      readUptimeMs: async () => 42_000,
      execTimeoutMs: 1_000,
    });
    expect(await hb.refresh()).toBe(true);
    const publish = execArgv.find((a) => a[2] === PUBLISH_SCRIPT);
    expect(publish).toBeDefined();
    expect(publish?.[5]).toBe(hostile);
    expect(publish?.[2]).toBe(PUBLISH_SCRIPT);
    expect(publish?.[2]).not.toContain("pwned");
  });

  it("concurrent writers use distinct temps and the destination only ever holds a complete value", async () => {
    const kernel = new FakeKernel();
    let reads = 0;
    const readUptimeMs = async () => {
      reads += 1;
      return reads * 1_000; // distinct uptime per refresh
    };
    const mk = () => new GateHeartbeat({
      executor: kernel,
      heartbeatPath: "/run/ecf/heartbeat",
      readUptimeMs,
      execTimeoutMs: 1_000,
    });
    const a = mk();
    const b = mk(); // a SECOND runtime instance sharing the same path
    const results = await Promise.all([
      a.refresh(), b.refresh(), a.refresh(), b.refresh(), a.refresh(), b.refresh(),
    ]);
    expect(results.every((r) => r === true)).toBe(true);
    // Every refresh used its own unique temp (no shared fixed .tmp).
    const temps = kernel.heartbeatTempWrites.map(([tmp]) => tmp);
    expect(temps.length).toBe(6);
    expect(new Set(temps).size).toBe(temps.length);
    // The destination was published 6 times and holds a complete value.
    expect(kernel.heartbeatWrites.length).toBe(6);
    const dst = kernel.heartbeatFiles.get("/run/ecf/heartbeat");
    expect(dst).toMatch(/^[0-9]+\.[0-9]{2}$/);
    expect(dst).toBe((6).toFixed(2)); // last rename wins, never torn
  });

  it("a failed rename publishes nothing, invalidates freshness and cleans up the unique tmp", async () => {
    const warnings: string[] = [];
    const kernel = new FakeKernel({
      failOn: (argv) => (argv[0] === "sh" && argv[2] === PUBLISH_SCRIPT ? "mv: cross-device link" : null),
    });
    const { executor, execArgv } = recording(kernel);
    const hb = new GateHeartbeat({
      executor,
      heartbeatPath: "/run/ecf/heartbeat",
      readUptimeMs: async () => 77_000,
      execTimeoutMs: 1_000,
      warn: (m) => warnings.push(m),
    });
    expect(await hb.refresh()).toBe(false);
    // Failed rename leaves NO fresh heartbeat behind…
    expect(kernel.heartbeatFiles.has("/run/ecf/heartbeat")).toBe(false);
    // …the orphaned unique temp is removed best-effort (positional rm)…
    const publish = execArgv.find((a) => a[2] === PUBLISH_SCRIPT);
    const cleanup = execArgv.filter((a) => a[2] === RM_SCRIPT);
    expect(publish).toBeDefined();
    expect(cleanup.length).toBe(1);
    expect(cleanup[0]?.[4]).toBe(publish?.[4]); // rm targets exactly the unique tmp
    expect(cleanup[0]?.[4]).not.toBe("/run/ecf/heartbeat");
    // …freshness is invalidated (never a clean-heartbeat claim)…
    expect(await hb.ageMs()).toBe("STALE");
    expect(warnings.some((w) => w.includes("heartbeat write failed"))).toBe(true);
  });

  it("a whole-publish failure never claims freshness (no heartbeat file written)", async () => {
    const failing: GateExecutor = {
      exec: async () => ({ code: 1, stdout: "", stderr: "disk unavailable" } satisfies GateExecResult),
    };
    const hb = new GateHeartbeat({
      executor: failing,
      heartbeatPath: "/run/ecf/other",
      readUptimeMs: async () => 20_000,
      execTimeoutMs: 1_000,
    });
    expect(await hb.refresh()).toBe(false);
    expect(await hb.ageMs()).toBe("STALE");
  });

  it("withdraw removes the heartbeat file and stays fail-closed", async () => {
    const kernel = new FakeKernel();
    const hb = new GateHeartbeat({
      executor: kernel,
      heartbeatPath: "/run/ecf/heartbeat",
      readUptimeMs: async () => 10_000,
      execTimeoutMs: 1_000,
    });
    expect(await hb.refresh()).toBe(true);
    expect(kernel.heartbeatFiles.has("/run/ecf/heartbeat")).toBe(true);
    await hb.withdraw();
    expect(kernel.heartbeatFiles.has("/run/ecf/heartbeat")).toBe(false);
    expect(await hb.ageMs()).toBe("STALE");
  });

  it("withdraw uses the positional-argv rm shape (no interpolated path)", async () => {
    const kernel = new FakeKernel();
    const { executor, execArgv } = recording(kernel);
    const hb = new GateHeartbeat({
      executor,
      heartbeatPath: "/run/ecf/heartbeat",
      readUptimeMs: async () => 10_000,
      execTimeoutMs: 1_000,
    });
    await hb.withdraw();
    const rm = execArgv.find((a) => a[2] === RM_SCRIPT);
    expect(rm).toBeDefined();
    expect(rm?.[4]).toBe("/run/ecf/heartbeat");
    expect(RM_SCRIPT).not.toContain("/run/ecf");
  });
});
