/**
 * B01 (#635/#646) standalone admin regression: with a REAL control-plane
 * store holding the live single-active file lock, the same-config `ecf admin`
 * standalone path must still start, bind its listener and degrade break-glass
 * SSH fail-closed — while a second standalone admin on the SAME deployment is
 * still refused. The holder is the production store class in this worker
 * process (exactly what `ecf serve` owns in production; the SQLite exclusive
 * lock is process-agnostic); the admin children are the real CLI processes
 * under test. The second-real-CP refusal boundary itself is asserted in
 * compose.test.ts; the Linux systemd-shape three-unit E3 remains a separate
 * environment gate.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SqliteStore } from "@ecf/control-plane";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "b01-admin-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function workspaceRoot(): string {
  let root = process.cwd();
  for (let i = 0; i < 10 && !existsSync(path.join(root, "pnpm-workspace.yaml")); i++) root = path.dirname(root);
  return root;
}

/** Spawn a child with full-drain lifecycle promises (S-T09 pattern):
 * assertions run only after exit AND both pipes reached end-of-stream. */
function spawnChild(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout.on("data", (c: Buffer) => stdout.push(c.toString()));
  child.stderr.on("data", (c: Buffer) => stderr.push(c.toString()));
  const childClosed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const stdoutDrained = new Promise<void>((resolve) => {
    child.stdout.once("end", () => resolve());
    child.stdout.once("close", () => resolve());
  });
  const stderrDrained = new Promise<void>((resolve) => {
    child.stderr.once("end", () => resolve());
    child.stderr.once("close", () => resolve());
  });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return { child, stdout, stderr, childClosed, stdoutDrained, stderrDrained, exited };
}

async function waitFor(probe: () => boolean, deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (probe()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return probe();
}

describe("B01 standalone admin: same-config CP + Admin coexistence over the real single-active boundary", () => {
  // Real store lock holder + two real CLI admin processes; well under the
  // default 30s budget in practice. The window is doubled to absorb
  // process-spawn jitter on loaded hosts.
  it("starts and serves standalone admin while the live lock is held, with break-glass SSH fail-closed and a second admin refused", async () => {
    const tmp = tempDir();
    const sharedCpDb = path.join(tmp, "ecf.sqlite");
    const adminDb = path.join(tmp, "admin.sqlite");
    const secret = "B01-standalone-5d93c1f7-never-echo";
    const root = workspaceRoot();
    const mainTs = path.join(root, "packages", "cli", "src", "main.ts");
    const configPath = path.join(tmp, "ecf.config.json");
    // fake provider: exercises the provider-backed capability wiring without
    // cloud credentials or any network effect (deterministic gate).
    writeFileSync(configPath, JSON.stringify({ deployment: "b01-standalone", providers: { fake: true } }));

    // 1) the "real CP" side: the production store class holding the live
    //    single-active lock — the exact state `ecf serve` freezes in D003.
    const holder = new SqliteStore(sharedCpDb);
    try {
      // 2) the same-config standalone admin: previously died here with
      // SqliteSingleActiveError (#635); must now start and bind.
      const adminSpawnEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ECF_DB_PATH: sharedCpDb,
        ECF_STORAGE_ROOT: path.join(tmp, "storage"),
        ECF_ADMIN_BOOTSTRAP_PASSWORD: secret,
        ALIBABA_CLOUD_ACCESS_KEY_ID: "",
        ALIBABA_CLOUD_ACCESS_KEY_SECRET: "",
        TENCENT_CLOUD_SECRET_ID: "",
        TENCENT_CLOUD_SECRET_KEY: "",
      };
      const admin = spawnChild(
        [mainTs, "admin", "--config", configPath, "--host", "127.0.0.1", "--port", "0", "--db", adminDb],
        tmp,
        adminSpawnEnv,
      );
      try {
        const started = await waitFor(() => admin.stdout.join("").includes("ECF Admin listening on"), 45_000);
        // Full startup output on failure for diagnosis (160-char truncation
        // hides exactly the line under test).
        if (!started) {
          throw new Error(
            `standalone admin did not bind a listener\nstdout:\n${admin.stdout.join("")}\nstderr:\n${admin.stderr.join("")}`,
          );
        }
        const out = admin.stdout.join("");
        // Provider-backed capability wiring stays present, on the EXTERNAL
        // CP URL — no copied admin config, no embedded CP announce.
        expect(out).toContain("cloud capabilities injected (providers: fake)");
        expect(out).toContain("(external)");
        expect(out).not.toContain("dev mode: embedded control plane");
        // Break-glass SSH degrades fail-closed in standalone (D001 durable
        // authority lives in the external CP's store, never a second one).
        expect(out).toContain("break-glass SSH is unavailable in standalone mode");
        expect(admin.stderr.join("")).not.toContain("SqliteSingleActiveError");

        // Capability readiness, not just process readiness: the bound
        // listener must actually answer HTTP.
        const match = out.match(/ECF Admin listening on (https?:\/\/\S+)/);
        expect(match).not.toBeNull();
        const listeningUrl = match![1]!;
        const response = await fetch(`${listeningUrl}/`, { signal: AbortSignal.timeout(5_000) });
        expect(response.status).toBeGreaterThan(0);

        // 3) a SECOND standalone admin on the SAME deployment is refused at
        // its single-admin admission — before any listener — while the held
        // live lock and the first admin keep running (S001/D003 outcome,
        // relocated off the live CP lock by the #635 fix).
        const second = spawnChild(
          [mainTs, "admin", "--config", configPath, "--host", "127.0.0.1", "--port", "0", "--db", adminDb],
          tmp,
          adminSpawnEnv,
        );
        const secondExit = await new Promise<number | null>((resolve) => {
          const timeout = setTimeout(() => resolve(null), 45_000);
          void second.exited.then((code) => {
            clearTimeout(timeout);
            resolve(code);
          });
        });
        expect(secondExit, `second admin did not exit: stdout=${second.stdout.join("")}\nstderr=${second.stderr.join("")}`).not.toBe(null);
        expect(secondExit).not.toBe(0);
        await Promise.all([second.childClosed, second.stdoutDrained, second.stderrDrained]);
        expect(second.stderr.join("")).toMatch(/single-active \/ database busy/);
        expect(second.stdout.join("")).not.toContain("ECF Admin listening on");
        // and the first admin is still serving
        expect(admin.child.exitCode).toBeNull();
      } finally {
        admin.child.kill("SIGTERM");
        await Promise.all([admin.childClosed, admin.stdoutDrained, admin.stderrDrained]);
        // The listener must release and the process must terminate (no hang,
        // no inert DB lock left behind). A Windows-emulated SIGTERM reports
        // signalCode with a null exitCode — terminate means either is set.
        expect(admin.child.exitCode ?? admin.child.signalCode).not.toBeNull();
      }
    } finally {
      holder.close();
      // #635 fix item 5: no inert DB lock survives the processes — the
      // shared store must admit a fresh single-active owner again.
      const probe = new SqliteStore(sharedCpDb);
      probe.close();
    }
  }, 150_000);
});
