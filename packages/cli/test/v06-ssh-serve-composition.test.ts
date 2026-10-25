/**
 * T07 serve production reachability (controller review R4): the trusted SSH
 * session composition must be reachable through the REAL `ecf serve` run
 * lifecycle — not only through direct buildSystem calls. SSH admission is
 * enabled ONLY via the trusted operator DI parameter; ordinary 2-arg CLI
 * serve stays SSH-disabled.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { run as serveRun } from "../src/commands/serve.ts";
import type { ServeSignalSource } from "../src/commands/serve.ts";
import { queryV06SshAuthorizedKeys } from "../src/v06-ssh-gateway-ipc.ts";
import {
  V06_SSH_WATCHDOG_LOCK_FILE, V06_SSH_WATCHDOG_RECEIPT_FILE,
} from "../src/v06-ssh-watchdog-child-protocol.ts";

const fp = (c: string) => "SHA256:" + c.repeat(43);
const fileOsDriverPath = fileURLToPath(
  new URL("./fixtures/v06-ssh-watchdog/file-os-driver.mjs", import.meta.url));

function ed25519Key(fill: number) {
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill),
  ]);
  return blob.toString("base64");
}

interface Rig {
  dir: string;
  configPath: string;
  socketPath: string;
  runDir: string;
  osStatePath: string;
  events: string[];
  out: string[];
  err: string[];
  signal: ServeSignalSource & { fire(signal: "SIGINT" | "SIGTERM"): void };
  ctx: Parameters<typeof serveRun>[1];
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function rig(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "runx-serve-ssh-"));
  dirs.push(dir);
  const configPath = join(dir, "ecf.config.json");
  writeFileSync(configPath, JSON.stringify({
    deployment: "deployment-a",
    tenant: "tenant-a",
    agentSecret: "agent-secret",
    dbPath: join(dir, "ecf.sqlite"),
    storage: { scheme: "mem" },
    v06: { workspace: { enabled: true, profileRef: "workspace-profile-01" } },
  }));
  const socketPath = join(dir, "gateway-auth.sock");
  const runDir = join(dir, "wd-run");
  const osStatePath = join(dir, "os-units.json");
  writeFileSync(osStatePath, JSON.stringify({ units: {} }));
  const events: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const listeners = new Map<string, () => void>();
  const signal: Rig["signal"] = {
    once: (event, listener) => { listeners.set(event, listener); },
    fire: (which) => { listeners.get(which)?.(); },
  };
  return {
    dir, configPath, socketPath, runDir, osStatePath, events, out, err, signal,
    ctx: {
      env: { ...process.env },
      stdout: (s) => { out.push(s); },
      stderr: (s) => { err.push(s); },
    },
  };
}

/** Drive the REAL serve run: start, wait for readiness output, fire the
 * shutdown signal, await exit. Returns the run's exit code. */
async function runServe(r: Rig, extraArgs: string[],
                        options: NonNullable<Parameters<typeof serveRun>[2]> = {}): Promise<number> {
  const finished = serveRun(
    ["--config", r.configPath, "--dev", "--port", "0", ...extraArgs], r.ctx,
    { ...options, signalSource: r.signal });
  const deadline = Date.now() + 30_000;
  while (!r.out.some((line) => line.includes("Press Ctrl+C to stop")) &&
         Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 25));
  }
  expect(r.out.some((line) => line.includes("Press Ctrl+C to stop"))).toBe(true);
  r.signal.fire("SIGTERM");
  return await finished;
}

describe("serve production reachability of the trusted SSH composition (T07)", () => {
  it("keeps SSH session admission disabled on ordinary 2-arg CLI serve", async () => {
    const r = await rig();
    const code = await runServe(r, []);
    expect(code).toBe(0);
    expect(r.out.some((line) => line.includes("ssh gateway"))).toBe(false);
    expect(r.err.join("\n")).not.toContain("ssh gateway session admission");
  });

  // The full chain (real UDS intake + independent watchdog child) requires
  // the Linux profile, like the peer-credentials suite.
  it.skipIf(process.platform !== "linux")("trusted DI starts the watchdog barrier and opens the real UDS through the real serve run, with ordered shutdown", async () => {
    const r = await rig();
    // The watchdog child is forked with the supervisor process env, so the
    // fake OS state path must be visible on process.env.
    const previousStateEnv = process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE;
    process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE = r.osStatePath;
    try {
      await runTrustedServe(r);
    } finally {
      if (previousStateEnv === undefined) delete process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE;
      else process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE = previousStateEnv;
    }
  }, 60_000);

  async function runTrustedServe(r: Rig): Promise<void> {
    const readUnits = () =>
      (JSON.parse(readFileSync(r.osStatePath, "utf8")) as {
        units: Record<string, { alive: boolean; invocation_id: string; cgroup: string }>;
      }).units;
    const writeUnits = (
      units: Record<string, { alive: boolean; invocation_id: string; cgroup: string }>,
    ) => writeFileSync(r.osStatePath, JSON.stringify({ units }));
    const trusted = {
      trustedSsh: {
        v06SshGateway: {
          gateway: { id: "gateway-a", host_key_fingerprint: fp("a") },
          resolver: { resolveTarget: async () => null },
          canAccessInstance: async () => true,
          isClientGatewayKeyApproved: async () => false,
          isPrincipalCurrent: async () => true,
        },
        v06SshSessions: {
          gatewayAccount: "runx_access",
          socketPath: r.socketPath,
          runDir: r.runDir,
          watchdog: { heartbeatMs: 1000, requestTimeoutMs: 10_000, driverModulePath: fileOsDriverPath },
          control: {
            attestUnit: async (s: { unit: string; invocation_id: string }) => {
              const u = readUnits()[s.unit];
              return u != null && u.alive === true && u.invocation_id === s.invocation_id;
            },
            unitAlive: async (unit: string) => readUnits()[unit]?.alive === true,
            terminateUnit: async (unit: string) => {
              r.events.push("terminate:" + unit);
              const units = readUnits();
              const u = units[unit];
              if (u == null || u.alive !== true) return "ALREADY_GONE" as const;
              u.alive = false;
              writeUnits(units);
              return "TERMINATED" as const;
            },
            listLiveDedicatedUnits: async () =>
              Object.entries(readUnits())
                .filter(([, u]) => u.alive === true)
                .map(([unit, u]) => ({ unit, cgroup: u.cgroup, invocation_id: u.invocation_id })),
            pauseAndVerifySshIntake: async () => { r.events.push("pause"); return true; },
            resumeSshIntake: async () => { r.events.push("resume-os"); return true; },
            verifyUnixPeer: async () => null,
          },
        },
      },
      signalSource: r.signal,
    };
    const finished = serveRun(
      ["--config", r.configPath, "--dev", "--port", "0"], r.ctx, trusted);
    const deadline = Date.now() + 30_000;
    while (!r.out.some((line) => line.includes("Press Ctrl+C to stop")) &&
           Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 25));
    }
    expect(r.out.some((line) => line.includes("Press Ctrl+C to stop"))).toBe(true);

    // The real serve run went through the startup barrier and opened the
    // real authorization UDS: READY is printed only when the intake opened
    // behind the running independent watchdog.
    expect(r.out.some((line) => line.includes(
      "ssh gateway: dedicated session admission open"))).toBe(true);
    expect(r.events).toEqual(["pause", "resume-os"]);
    expect(existsSync(r.socketPath)).toBe(true);
    expect(existsSync(join(r.runDir, V06_SSH_WATCHDOG_LOCK_FILE))).toBe(true);
    // The intake is genuinely serving: a well-formed query reaches it and
    // fails closed (peer identity is not OS-verified in this rig).
    expect(await queryV06SshAuthorizedKeys({
      socketPath: r.socketPath, requestedAccount: "runx_access",
      keyType: "ssh-ed25519", keyBlobBase64: ed25519Key(7),
    })).toBe("");

    r.signal.fire("SIGTERM");
    expect(await finished).toBe(0);
    // Ordered shutdown: the SSH intake/watchdog stopped (acknowledged,
    // receipted) BEFORE the CP close resolved the run — at resolution the
    // lock is already gone and the controlled-stop receipt is on disk.
    expect(existsSync(join(r.runDir, V06_SSH_WATCHDOG_LOCK_FILE))).toBe(false);
    const receipt = JSON.parse(
      readFileSync(join(r.runDir, V06_SSH_WATCHDOG_RECEIPT_FILE), "utf8")) as {
      reason: string; verified_kills: number; remaining_bound: number;
    };
    expect(receipt).toMatchObject({
      reason: "controlled-stop", verified_kills: 0, remaining_bound: 0,
    });
  }
});
