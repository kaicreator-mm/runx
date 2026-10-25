/**
 * CLI unit tests: config loading (defaults / env overrides / file merge),
 * the Job API commands against an in-process control plane on an ephemeral
 * port, http-client error surfacing via a stub fetch, the offers command
 * against FakeProvider, and `verify offers` with a stubbed provider writing
 * evidence to a tmp reports dir. No cloud, no external network (rule 7).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connect, createServer, type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EcfError, verifyAgentToken } from "@ecf/contracts";
import { AdminStore } from "@ecf/admin";
import { CliConfigSchema, loadConfig } from "../src/config.ts";
import { buildSystem } from "../src/compose.ts";
import type { System } from "../src/compose.ts";
import { CpClient } from "../src/http-client.ts";
import type { CliFetch } from "../src/http-client.ts";
import { runCli } from "../src/main.ts";
import type { CommandContext } from "../src/context.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;

function makeCtx(env: Record<string, string | undefined> = {}, fetchImpl?: CliFetch): { ctx: CommandContext; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    ctx: { env, stdout: (s) => out.push(s), stderr: (s) => err.push(s), fetchImpl },
    out,
    err,
  };
}

// Distinct loopback ports the OS reports free right now, for tests that must
// name a port up front (a refused child's "never listened" probe, or a child
// that binds after spawn). All listeners are held open together so the ports
// are pairwise distinct, then released for the child. Hard-coded ports collide
// when two suites run on one host: another run's live child can hold the same
// port, which makes the "nothing listens on the requested port" oracle lie.
async function reserveLoopbackPorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, () => new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
      const srv = createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => resolve(srv));
    })),
  );
  const ports = servers.map((srv) => (srv.address() as AddressInfo).port);
  await Promise.all(servers.map((srv) => new Promise<void>((resolve) => srv.close(() => resolve()))));
  return ports;
}

function spec(key: string, cpu = 1): Record<string, unknown> {
  return {
    job: { idempotency_key: key, tenant: "default", source: "generic" },
    compute: { cpu, memory_gib: 1, max_seconds: 600 },
    runtime: { image: "registry.local/test/node", digest: DIGEST },
    execution: { command: ["node", "-e", "console.log('hi')"], timeout_seconds: 30, side_effects: "none" },
  };
}

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

describe("config", () => {
  it("applies dev-friendly defaults with zero input", () => {
    const { config, warnings } = loadConfig("", {}, {});
    expect(config.deployment).toBe("dev");
    expect(config.homeRegion).toBe("fake-east");
    expect(config.storage.scheme).toBe("fs");
    expect(config.storage.root).toBe(".ecf/storage");
    expect(config.dbPath).toBe(".ecf/ecf.sqlite");
    expect(config.listen).toEqual({ host: "127.0.0.1", port: 8787 });
    expect(config.verify.reportsDir).toBe("verify-reports");
    expect(config.verify.ttlMinutes).toBe(35);
    expect(config.allowOnDemandFallback).toBe(false);
    // agent secret generated + warned (ephemeral dev secret)
    expect(config.agentSecret.length).toBeGreaterThanOrEqual(32);
    expect(warnings.some((w) => w.includes("EPHEMERAL"))).toBe(true);
  });

  it("maps ECF_* env overrides", () => {
    const { config } = loadConfig(
      "",
      {
        ECF_DEPLOYMENT: "prod",
        ECF_HOME_REGION: "cn-hangzhou",
        ECF_AGENT_SECRET: "s3cr3t-agent",
        ECF_ADMIN_TOKEN: "adm1n",
        ECF_DB_PATH: "/var/ecf/db.sqlite",
        ECF_STORAGE_ROOT: "/var/ecf/storage",
        ECF_LISTEN_HOST: "0.0.0.0",
        ECF_LISTEN_PORT: "9999",
        ECF_ALLOW_ON_DEMAND: "true",
        ECF_PROVIDER_ALIYUN: "1",
        ECF_PROVIDER_TENCENT: "0",
        ECF_PROVIDER_FAKE: "yes",
        ECF_WOODPECKER_URL: "https://wp.example",
        ECF_WOODPECKER_TOKEN: "wp-token",
      },
      {},
    );
    expect(config.deployment).toBe("prod");
    expect(config.homeRegion).toBe("cn-hangzhou");
    expect(config.agentSecret).toBe("s3cr3t-agent");
    expect(config.adminToken).toBe("adm1n");
    expect(config.dbPath).toBe("/var/ecf/db.sqlite");
    expect(config.storage.root).toBe("/var/ecf/storage");
    expect(config.listen).toEqual({ host: "0.0.0.0", port: 9999 });
    expect(config.allowOnDemandFallback).toBe(true);
    expect(config.providers.aliyun).not.toBeNull();
    expect(config.providers.aliyun?.provisionNetwork).toBe(false);
    expect(config.providers.tencent).toBeNull();
    expect(config.providers.fake).toBe(true);
    expect(config.woodpecker?.serverUrl).toBe("https://wp.example");
    expect(config.woodpecker?.token).toBe("wp-token");
  });

  it("merges file < env < overrides", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ecf-cli-cfg-"));
    try {
      const file = path.join(dir, "ecf.config.json");
      writeFileSync(
        file,
        JSON.stringify({
          deployment: "from-file",
          homeRegion: "file-region",
          providers: { fake: true, aliyun: { defaultRegion: "cn-beijing" } },
          listen: { port: 1234 },
          verify: { reportsDir: "file-reports" },
        }),
        "utf8",
      );
      const a = loadConfig(file, {}, {});
      expect(a.source).toBe(file);
      expect(a.config.deployment).toBe("from-file");
      expect(a.config.listen).toEqual({ host: "127.0.0.1", port: 1234 });
      expect(a.config.providers.aliyun?.defaultRegion).toBe("cn-beijing");
      expect(a.config.verify.reportsDir).toBe("file-reports");

      const b = loadConfig(file, { ECF_DEPLOYMENT: "from-env" }, {});
      expect(b.config.deployment).toBe("from-env");
      expect(b.config.homeRegion).toBe("file-region"); // untouched file value survives

      const c = loadConfig(file, { ECF_DEPLOYMENT: "from-env" }, { deployment: "from-overrides" });
      expect(c.config.deployment).toBe("from-overrides");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid values with EcfError(validation)", () => {
    expect(() => loadConfig("", { ECF_LISTEN_PORT: "abc" }, {})).toThrowError(EcfError);
    expect(() => loadConfig("", {}, { deployment: "" })).toThrowError(/invalid ecf config/);
    expect(() => loadConfig(path.join(tmpdir(), "definitely-missing-ecf.json"), {}, {})).toThrowError(/not found/);
  });

  it("accepts the autoscaler egress class for gated launcher jobs", () => {
    const { config } = loadConfig("", {}, {
      agentSecret: "test-secret",
      woodpecker: { egressClass: "none" },
    });
    expect(config.woodpecker?.egressClass).toBe("none");
  });

  it("parses the documented example config shape", () => {
    // Repo-root example file, resolved relative to this test file (cwd-independent).
    const examplePath = fileURLToPath(new URL("../../../ecf.config.example.json", import.meta.url));
    const example = JSON.parse(readFileSync(examplePath, "utf8"));
    const config = CliConfigSchema.parse(example);
    expect(config.deployment.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// http-client error surfacing (stub fetch — no network)
// ---------------------------------------------------------------------------

describe("http-client", () => {
  it("surfaces {error:{code,message}} as EcfError and maps usage/not_found to exit 2", async () => {
    const body = JSON.stringify({ error: { code: "not_found", message: "job not found: nope", details: null } });
    const fetchImpl: CliFetch = async () => ({ status: 404, json: async () => JSON.parse(body), text: async () => body });
    const { ctx, err } = makeCtx({}, fetchImpl);
    const code = await runCli(["status", "nope", "--cp", "http://cp.invalid"], ctx);
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("not_found");
    expect(err.join("\n")).toContain("job not found: nope");
  });

  it("reports unreachable control planes clearly", async () => {
    const fetchImpl: CliFetch = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    const { ctx, err } = makeCtx({}, fetchImpl);
    const code = await runCli(["jobs", "--cp", "http://127.0.0.1:1"], ctx);
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("cannot reach control plane");
  });

  it("CpClient sends the bearer admin token", async () => {
    let seenAuth = "";
    const fetchImpl: CliFetch = async (_url, init) => {
      seenAuth = init.headers["authorization"] ?? "";
      return { status: 200, json: async () => ({ ok: true, deployment: "d" }), text: async () => '{"ok":true,"deployment":"d"}' };
    };
    const client = new CpClient({ baseUrl: "http://x", token: "tok", fetchImpl });
    await client.health();
    expect(seenAuth).toBe("Bearer tok");
  });
});

// ---------------------------------------------------------------------------
// Job API commands against an in-process control plane
// ---------------------------------------------------------------------------

describe("job API commands (live in-process control plane)", () => {
  let system: System;
  let cpUrl: string;
  const baseArgs = ["--cp", "", "--token", "test-admin"] as string[];

  beforeAll(async () => {
    const { config } = loadConfig("", {}, {
      deployment: "cli-test",
      homeRegion: "fake-east",
      agentSecret: "cli-test-secret",
      adminToken: "test-admin",
      dbPath: ":memory:",
      storage: { scheme: "mem" },
      providers: { fake: true },
      listen: { host: "127.0.0.1", port: 0 },
    });
    system = buildSystem(config, { dev: true, env: {} });
    await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
    system.cp.start();
    const addr = system.cp.api.server.address() as AddressInfo;
    cpUrl = `http://127.0.0.1:${addr.port}`;
    baseArgs[1] = cpUrl;
  });

  afterAll(async () => {
    system.cp.stop();
    await system.cp.close();
  });

  it("submits, replays idempotently, shows status/jobs, cancels, lists artifacts/evidence/logs", async () => {
    // submit
    const { ctx: subCtx, out: subOut } = makeCtx();
    const subCode = await runCli(["submit", "--spec", JSON.stringify(spec("cli-job-1")), ...baseArgs], subCtx);
    expect(subCode).toBe(0);
    const jobId = /job_id:\s+(\S+)/.exec(subOut.join("\n"))?.[1] as string;
    expect(jobId).toMatch(/^job-/);
    expect(subOut.join("\n")).toContain("(created)");

    // idempotent replay (AC8 at the API level)
    const { ctx: repCtx, out: repOut } = makeCtx();
    const repCode = await runCli(["submit", "--spec", JSON.stringify(spec("cli-job-1")), ...baseArgs], repCtx);
    expect(repCode).toBe(0);
    expect(repOut.join("\n")).toContain("replay");
    expect(repOut.join("\n")).toContain(jobId);

    // status (human + json)
    const { ctx: stCtx, out: stOut } = makeCtx();
    expect(await runCli(["status", jobId, ...baseArgs], stCtx)).toBe(0);
    expect(stOut.join("\n")).toContain(jobId);
    const { ctx: stjCtx, out: stjOut } = makeCtx();
    expect(await runCli(["status", jobId, "--json", ...baseArgs], stjCtx)).toBe(0);
    const statusJson = JSON.parse(stjOut.join("\n")) as { job: { job_id: string; state: string } };
    expect(statusJson.job.job_id).toBe(jobId);

    // jobs list
    const { ctx: jlCtx, out: jlOut } = makeCtx();
    expect(await runCli(["jobs", ...baseArgs], jlCtx)).toBe(0);
    expect(jlOut.join("\n")).toContain(jobId);

    // logs / artifacts / evidence render without error
    const { ctx: lgCtx } = makeCtx();
    expect(await runCli(["logs", jobId, ...baseArgs], lgCtx)).toBe(0);
    const { ctx: arCtx, out: arOut } = makeCtx();
    expect(await runCli(["artifacts", jobId, ...baseArgs], arCtx)).toBe(0);
    expect(arOut.join("\n")).toContain("(no rows)");
    const { ctx: evCtx } = makeCtx();
    expect(await runCli(["evidence", jobId, ...baseArgs], evCtx)).toBe(0);

    // cancel
    const { ctx: ccCtx, out: ccOut } = makeCtx();
    expect(await runCli(["cancel", jobId, ...baseArgs], ccCtx)).toBe(0);
    expect(ccOut.join("\n")).toContain("cancel requested");

    // leases list (empty or not — must render)
    const { ctx: lsCtx } = makeCtx();
    expect(await runCli(["leases", ...baseArgs], lsCtx)).toBe(0);
  });

  it("registers and lists fixed pool nodes (admin-gated)", async () => {
    const { ctx, out } = makeCtx();
    const code = await runCli(
      ["pool", "register", "--node-id", "cli-node", "--cpu", "2", "--mem", "4", "--region", "fake-east", ...baseArgs],
      ctx,
    );
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("registered pool node cli-node");

    const { ctx: lCtx, out: lOut } = makeCtx();
    expect(await runCli(["pool", "list", ...baseArgs], lCtx)).toBe(0);
    expect(lOut.join("\n")).toContain("cli-node");

    // without the admin token → 401 surfaces as exit 1
    const { ctx: noAuth, err: noAuthErr } = makeCtx();
    const noAuthCode = await runCli(
      ["pool", "register", "--node-id", "x", "--cpu", "1", "--mem", "1", "--cp", cpUrl],
      noAuth,
    );
    expect(noAuthCode).toBe(1);
    expect(noAuthErr.join("\n")).toContain("unauthorized");
  });

  it("rejects bad usage with exit code 2", async () => {
    const { ctx, err } = makeCtx();
    expect(await runCli(["status"], ctx)).toBe(2);
    expect(err.join("\n")).toContain("requires a job id");
    const { ctx: c2 } = makeCtx();
    expect(await runCli(["submit", ...baseArgs], c2)).toBe(2);
    const { ctx: c3, err: e3 } = makeCtx();
    expect(await runCli(["submit", "--spec", "{not json", ...baseArgs], c3)).toBe(2);
    expect(e3.join("\n")).toContain("not valid JSON");
    const { ctx: c4, err: e4 } = makeCtx();
    expect(await runCli(["pool", "bogus"], c4)).toBe(2);
    expect(e4.join("\n")).toContain("unknown pool subcommand");
  });
});

// ---------------------------------------------------------------------------
// offers command (FakeProvider, no control plane)
// ---------------------------------------------------------------------------

describe("offers command", () => {
  it("prints a ranked table and --json against FakeProvider", async () => {
    const { ctx, out } = makeCtx({ ECF_PROVIDER_FAKE: "1" });
    const code = await runCli(["offers", "--cpu", "2", "--mem", "4", "--provider", "fake", "--top", "5", "--config", ""], ctx);
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("TYPE");
    expect(text).toContain("fake.c1.large");

    const { ctx: jCtx, out: jOut } = makeCtx({ ECF_PROVIDER_FAKE: "1" });
    const jCode = await runCli(["offers", "--cpu", "2", "--mem", "4", "--provider", "fake", "--top", "5", "--check-stock", "--json", "--config", ""], jCtx);
    expect(jCode).toBe(0);
    const data = JSON.parse(jOut.join("\n")) as {
      offers: { rank: number; offer: { provider: string; instance_type: string }; total: number; in_stock?: boolean }[];
    };
    expect(data.offers.length).toBeGreaterThan(0);
    expect(data.offers.length).toBeLessThanOrEqual(5);
    expect(data.offers[0]?.offer.provider).toBe("fake");
    expect(data.offers[0]?.in_stock).toBe(true);
    // ranked cheapest-total first
    const totals = data.offers.map((o) => o.total);
    expect(totals).toEqual([...totals].sort((a, b) => a - b));
  });

  it("fails with guidance when no provider is available", async () => {
    const { ctx, err } = makeCtx({});
    const code = await runCli(["offers", "--cpu", "2", "--mem", "4", "--provider", "aliyun", "--config", ""], ctx);
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("no providers available");
  });
});

// ---------------------------------------------------------------------------
// verify offers with a stubbed provider (FakeProvider — no live calls)
// ---------------------------------------------------------------------------

describe("verify offers (stubbed provider)", () => {
  it("writes timestamped evidence JSON to the reports dir", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ecf-cli-verify-"));
    try {
      const { ctx, out } = makeCtx({ ECF_ADMIN_TOKEN: "super-secret-token-value" });
      const code = await runCli(
        ["verify", "offers", "--provider", "fake", "--cpu", "2", "--mem", "4", "--out", dir, "--config", ""],
        ctx,
      );
      expect(code).toBe(0);
      expect(out.join("\n")).toContain("evidence written");

      const file = path.join(dir, "v1-offers-fake.json");
      const evidence = JSON.parse(readFileSync(file, "utf8")) as {
        tool: string;
        generated_at: string;
        provider: string;
        requirement: { cpu: number; memory_gib: number };
        ranked_offers: { rank: number; offer: { provider: string }; total: number }[];
        stock_checks: { in_stock: boolean | string }[];
        notes: string[];
      };
      expect(evidence.provider).toBe("fake");
      expect(evidence.generated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(evidence.requirement.cpu).toBe(2);
      expect(evidence.ranked_offers.length).toBeGreaterThan(0);
      expect(evidence.ranked_offers[0]?.offer.provider).toBe("fake");
      expect(evidence.stock_checks.length).toBeGreaterThan(0);
      expect(evidence.stock_checks[0]?.in_stock).toBe(true);
      // security red line: no sensitive env value ever reaches the evidence
      expect(readFileSync(file, "utf8")).not.toContain("super-secret-token-value");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// agent-boot (token issuance)
// ---------------------------------------------------------------------------

describe("agent-boot", () => {
  it("signs a verifiable pool agent token and prints exportable env lines", async () => {
    const { ctx, out } = makeCtx({ ECF_AGENT_SECRET: "boot-secret", ECF_LISTEN_PORT: "8787" });
    const code = await runCli(["agent-boot", "--agent-id", "a1", "--node-id", "n1", "--config", ""], ctx);
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("ECF_CONTROL_PLANE_URL=http://127.0.0.1:8787");
    expect(text).toContain("ECF_ROLE=pool");
    expect(text).toContain("ECF_LEASE_ID=n1");
    const token = /ECF_AGENT_TOKEN=(\S+)/.exec(text)?.[1] as string;
    expect(verifyAgentToken(token, "boot-secret")).toEqual({ agent_id: "a1", lease_id: "n1", epoch: 1 });
    // a wrong secret must not verify
    expect(verifyAgentToken(token, "other-secret")).toBeUndefined();
  });

  it("requires an identity and rejects bad epochs", async () => {
    const { ctx } = makeCtx({ ECF_AGENT_SECRET: "boot-secret" });
    expect(await runCli(["agent-boot", "--config", ""], ctx)).toBe(2);
    const { ctx: c2 } = makeCtx({ ECF_AGENT_SECRET: "boot-secret" });
    expect(await runCli(["agent-boot", "--node-id", "n1", "--epoch", "0", "--config", ""], c2)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// usage / help
// ---------------------------------------------------------------------------

describe("usage", () => {
  it("prints help and maps unknown commands to exit 2", async () => {
    const { ctx, out } = makeCtx();
    expect(await runCli(["--help"], ctx)).toBe(0);
    expect(out.join("\n")).toContain("Usage: ecf");
    expect(out.join("\n")).toContain("verify lifecycle");

    const { ctx: uCtx, err: uErr } = makeCtx();
    expect(await runCli(["bogus-command"], uCtx)).toBe(2);
    expect(uErr.join("\n")).toContain("unknown command");

    const { ctx: eCtx } = makeCtx();
    expect(await runCli([], eCtx)).toBe(2); // bare invocation prints usage, exit 2
  });

  it("prints per-command help via `ecf <cmd> --help` and `ecf help <cmd>`", async () => {
    const { ctx, out } = makeCtx();
    expect(await runCli(["serve", "--help"], ctx)).toBe(0);
    expect(out.join("\n")).toContain("ecf serve");
    expect(out.join("\n")).toContain("--dev");

    const { ctx: hCtx, out: hOut } = makeCtx();
    expect(await runCli(["help", "verify"], hCtx)).toBe(0);
    expect(hOut.join("\n")).toContain("verify lifecycle");

    const { ctx: fCtx, out: fOut } = makeCtx();
    expect(await runCli(["logs", "-h"], fCtx)).toBe(0);
    expect(fOut.join("\n")).toContain("ecf logs");

    const { ctx: ukCtx, err: ukErr } = makeCtx();
    expect(await runCli(["help", "nope"], ukCtx)).toBe(2);
    expect(ukErr.join("\n")).toContain("unknown command: nope");
  });
});

// ---------------------------------------------------------------------------
// S001: fail-closed admin bootstrap (Issue #33)
// ---------------------------------------------------------------------------

describe("ecf admin bootstrap (S001)", () => {
  it("fresh admin DB without ECF_ADMIN_BOOTSTRAP_PASSWORD fails closed before any listener", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "ecf-cli-s001-"));
    try {
      const { ctx, out, err } = makeCtx({ ECF_ADMIN_DB: path.join(tmp, "admin.sqlite") });
      const code = await runCli(["admin"], ctx);
      expect(code).toBe(2);
      const stderr = err.join("\n");
      expect(stderr).toContain("ECF_ADMIN_BOOTSTRAP_PASSWORD");
      expect(stderr).not.toContain("admin/admin");
      expect(out).toHaveLength(0); // nothing was started or advertised
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("S-T06: help/usage advertise the bootstrap secret workflow, never admin/admin", async () => {
    const { ctx, out } = makeCtx();
    expect(await runCli(["--help"], ctx)).toBe(0);
    const usage = out.join("\n");
    expect(usage).not.toContain("admin/admin");
    expect(usage).toContain("ECF_ADMIN_BOOTSTRAP_PASSWORD");

    const { ctx: hCtx, out: hOut } = makeCtx();
    expect(await runCli(["help", "admin"], hCtx)).toBe(0);
    const adminHelp = hOut.join("\n");
    expect(adminHelp).not.toContain("admin/admin");
    expect(adminHelp).toContain("ECF_ADMIN_BOOTSTRAP_PASSWORD");
    expect(adminHelp).toContain("fail-closed");
  });

  it("S-T06: an explicit-secret CLI startup succeeds and the supplied secret appears nowhere in captured stdout/stderr", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "ecf-cli-s001-ok-"));
    const secret = "S001-leak-probe-9f2c4b7a-never-echo";
    const dbPath = path.join(tmp, "admin.sqlite");
    // locate the workspace root from cwd (vitest's import.meta.url is not the
    // test file's own path), then run the real CLI entry in a child process
    let root = process.cwd();
    for (let i = 0; i < 10 && !existsSync(path.join(root, "pnpm-workspace.yaml")); i++) root = path.dirname(root);
    const mainTs = path.join(root, "packages", "cli", "src", "main.ts");
    const child = spawn(
      process.execPath,
      [mainTs, "admin", "--host", "127.0.0.1", "--port", "0", "--db", dbPath],
      {
        cwd: tmp, // keep cwd-relative defaults (.ecf, verify-reports) out of the repo
        env: {
          ...process.env,
          ECF_ADMIN_BOOTSTRAP_PASSWORD: secret,
          // keep the child off real clouds regardless of the host shell env
          ALIBABA_CLOUD_ACCESS_KEY_ID: "",
          ALIBABA_CLOUD_ACCESS_KEY_SECRET: "",
          TENCENT_CLOUD_SECRET_ID: "",
          TENCENT_CLOUD_SECRET_KEY: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    child.stdout.on("data", (c: Buffer) => stdout.push(c.toString()));
    child.stderr.on("data", (c: Buffer) => stderr.push(c.toString()));
    // P2-1 (#69 R1): `exit` alone does NOT mean the stdio pipes are drained —
    // buffered output can still arrive after exit. Capture lifecycle promises
    // up front so no event can be missed, then after termination await the
    // child `close` event (exit AND all stdio streams closed) AND explicit
    // end-of-stream on both pipes before asserting over the merged output.
    const childClosed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const stdoutDrained = new Promise<void>((resolve) => {
      child.stdout.once("end", () => resolve());
      child.stdout.once("close", () => resolve());
    });
    const stderrDrained = new Promise<void>((resolve) => {
      child.stderr.once("end", () => resolve());
      child.stderr.once("close", () => resolve());
    });
    try {
      // wait for the FULL startup banner: the auth line is printed right after
      // listen(), so waiting for it (not just the listening line) avoids racing
      // the remaining stdout lines
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline && !stdout.join("").includes("auth: first boot requires") && child.exitCode === null) {
        await new Promise((r) => setTimeout(r, 50));
      }
      // diagnostic context on the assertion, so a child-side startup failure
      // is visible in the vitest output instead of an empty-vs-expected diff
      expect(stdout.join(""), `child exitCode=${child.exitCode} stderr=${stderr.join("").slice(0, 400)}`).toContain("ECF Admin listening on");
      expect(stdout.join("")).toContain("auth: first boot requires ECF_ADMIN_BOOTSTRAP_PASSWORD");
    } finally {
      child.kill("SIGTERM");
      // `close` = exit + stdio streams fully closed; the two drain promises
      // additionally guarantee both pipes reached end-of-stream, so `captured`
      // below is the COMPLETE output the child will ever produce.
      await childClosed;
      await stdoutDrained;
      await stderrDrained;
    }
    // the child has exited and both pipes are drained: run the leak negatives over its COMPLETE output
    const captured = `${stdout.join("")}\n${stderr.join("")}`;
    expect(captured).not.toContain(secret); // the supplied value never leaks
    expect(captured).not.toContain("admin/admin");
    // the secret was actually consumed: exactly one admin authenticates with it
    // (Windows may release the child's file handles shortly after exit — retry)
    let store: AdminStore | null = null;
    for (let i = 0; i < 20 && !store; i++) {
      try {
        store = new AdminStore(dbPath);
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    try {
      expect(store).not.toBeNull();
      expect(store!.listUsers().filter((u) => u.username === "admin")).toHaveLength(1);
      expect(store!.authenticate("admin", secret)?.role).toBe("admin");
      expect(store!.authenticate("admin", "not-the-secret")).toBeUndefined();
    } finally {
      store?.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("S-T06: --dev without a secret is refused before the embedded control plane can bind or announce", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "ecf-cli-s001-dev-"));
    try {
      const port = (await reserveLoopbackPorts(1))[0]!;
      const { ctx, out, err } = makeCtx({ ECF_ADMIN_DB: path.join(tmp, "admin.sqlite") });
      const code = await runCli(["admin", "--dev", "--port", String(port)], ctx);
      expect(code).toBe(2);
      const stderr = err.join("\n");
      expect(stderr).toContain("ECF_ADMIN_BOOTSTRAP_PASSWORD");
      expect(stderr).not.toContain("admin/admin");
      // The dev-mode announce prints only after the embedded CP listen()
      // succeeded — its absence is the observable no-listener-bound guard.
      expect(out).toHaveLength(0);
      expect(out.join("\n")).not.toContain("dev mode: embedded control plane");
      // and nothing accepts connections on the requested admin port either
      const listening = await new Promise<boolean>((resolve) => {
        const s = connect({ host: "127.0.0.1", port, timeout: 500 });
        s.once("connect", () => { s.destroy(); resolve(true); });
        s.once("timeout", () => { s.destroy(); resolve(false); });
        s.once("error", () => resolve(false));
      });
      expect(listening).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // Post-D003 semantic rebind of the S001 bootstrap-concurrency oracle
  // (Controller comment 5912903662, #83 P2-1). The real composition root
  // orders startup: AdminStore fresh-DB pre-check → buildSystem →
  // createControlPlane → new SqliteStore(cp db) [D003 single-active
  // admission, exclusive + process-lifetime] → createAdminServer →
  // ensureBootstrapAdmin() insert → app.listen. A second simultaneous real
  // admin process on one deployment therefore dies at Store admission —
  // before its listener binds and before its own bootstrap insert runs —
  // which is exactly the fail-closed single-admin outcome S001 froze.
  it("S-T09 (post-D003 rebind): a second simultaneous real admin process is refused at single-active Store admission before listen/bootstrap; an orderly restart of the same deployment still succeeds without a secret", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "ecf-cli-s001-d003-"));
    const secret = "S001-d003-rebind-4e91c2d8-never-echo";
    const dbPath = path.join(tmp, "admin.sqlite");
    // workspace root from cwd (same discovery as S-T06), real CLI entry
    let root = process.cwd();
    for (let i = 0; i < 10 && !existsSync(path.join(root, "pnpm-workspace.yaml")); i++) root = path.dirname(root);
    const mainTs = path.join(root, "packages", "cli", "src", "main.ts");
    const childEnv = {
      ...process.env,
      // one shared deployment: same cwd ⇒ same .ecf/ecf.sqlite CP database
      ECF_ADMIN_BOOTSTRAP_PASSWORD: secret,
      ALIBABA_CLOUD_ACCESS_KEY_ID: "",
      ALIBABA_CLOUD_ACCESS_KEY_SECRET: "",
      TENCENT_CLOUD_SECRET_ID: "",
      TENCENT_CLOUD_SECRET_KEY: "",
    };
    const spawnAdmin = (args: string[], env: NodeJS.ProcessEnv) => {
      const child = spawn(process.execPath, [mainTs, "admin", ...args], {
        cwd: tmp,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdout: string[] = [];
      const stderr: string[] = [];
      child.stdout.on("data", (c: Buffer) => stdout.push(c.toString()));
      child.stderr.on("data", (c: Buffer) => stderr.push(c.toString()));
      // full-drain lifecycle promises captured up front (S-T06 pattern):
      // assertions run only after exit AND both pipes reached end-of-stream.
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
    };
    const waitFor = async (probe: () => boolean, deadlineMs: number): Promise<boolean> => {
      const deadline = Date.now() + deadlineMs;
      while (Date.now() < deadline) {
        if (probe()) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return probe();
    };
    const portFree = async (port: number): Promise<boolean> => {
      const s = connect({ host: "127.0.0.1", port, timeout: 500 });
      return await new Promise<boolean>((resolve) => {
        s.once("connect", () => { s.destroy(); resolve(false); });
        s.once("timeout", () => { s.destroy(); resolve(true); });
        s.once("error", () => resolve(true));
      });
    };

    // 1) first real admin process: boots, bootstraps exactly one admin, listens
    const first = spawnAdmin(["--host", "127.0.0.1", "--port", "0", "--db", dbPath], childEnv);
    try {
      const booted = await waitFor(() => first.stdout.join("").includes("ECF Admin listening on") || first.child.exitCode !== null, 45_000);
      expect(booted, `first child failed: exit=${first.child.exitCode} stderr=${first.stderr.join("").slice(0, 400)}`).toBe(true);
      expect(first.stdout.join("")).toContain("ECF Admin listening on");

      // 2) second simultaneous real admin process on the SAME deployment:
      //    refused at D003 single-active Store admission — non-zero exit,
      //    single-active error surfaced, never reaches listen/bootstrap.
      const secondPort = (await reserveLoopbackPorts(1))[0]!;
      const second = spawnAdmin(["--host", "127.0.0.1", "--port", String(secondPort), "--db", dbPath], childEnv);
      const secondExit = await Promise.race([second.exited, new Promise<null>((r) => setTimeout(() => r(null), 45_000))]);
      expect(secondExit, `second child did not exit: stdout=${second.stdout.join("").slice(0, 300)}`).not.toBe(null);
      expect(secondExit).not.toBe(0); // fail closed, not a silent second instance
      await second.childClosed; // exit + stdio streams fully closed
      await second.stdoutDrained;
      await second.stderrDrained;
      const secondOut = second.stdout.join("");
      const secondErr = second.stderr.join("");
      expect(secondErr).toMatch(/single-active \/ database busy/);
      expect(secondErr).toContain(".ecf/ecf.sqlite"); // names the owned database path (config default, forward slashes)
      expect(secondOut).not.toContain("ECF Admin listening on"); // never announced
      expect(secondOut).not.toContain("auth: first boot requires"); // never reached the listen banner
      // and nothing accepts connections on the port the second child requested
      expect(await portFree(secondPort)).toBe(true);
      // no bootstrap secret leak through either surface of the refused child
      expect(`${secondOut}\n${secondErr}`).not.toContain(secret);
    } finally {
      // orderly shutdown of the owner: listener closed, stores closed,
      // D003 lock released with the process
      first.child.kill("SIGTERM");
      await first.childClosed;
      await first.stdoutDrained;
      await first.stderrDrained;
    }

    // 3) legitimate sequential restart of the SAME deployment, now WITHOUT any
    //    secret: the persisted scrypt admin satisfies the S001 precondition,
    //    the released single-active lock admits the successor, bootstrap is
    //    not rerun, and the process reaches listen.
    const { ECF_ADMIN_BOOTSTRAP_PASSWORD: _omit, ...restartEnv } = childEnv;
    void _omit;
    const third = spawnAdmin(["--host", "127.0.0.1", "--port", "0", "--db", dbPath], restartEnv);
    try {
      const restarted = await waitFor(() => third.stdout.join("").includes("ECF Admin listening on") || third.child.exitCode !== null, 45_000);
      expect(restarted, `restart child failed: exit=${third.child.exitCode} stderr=${third.stderr.join("").slice(0, 400)}`).toBe(true);
      expect(third.stdout.join("")).toContain("ECF Admin listening on");
    } finally {
      third.child.kill("SIGTERM");
      await third.childClosed;
      await third.stdoutDrained;
      await third.stderrDrained;
    }

    // 4) persisted state across the whole scenario: exactly ONE scrypt admin,
    //    authenticating with the original secret and nothing else.
    let store: AdminStore | null = null;
    for (let i = 0; i < 20 && !store; i++) {
      try {
        store = new AdminStore(dbPath);
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    try {
      expect(store).not.toBeNull();
      const users = store!.listUsers();
      expect(users).toHaveLength(1);
      expect(users[0]?.username).toBe("admin");
      expect(users[0]?.role).toBe("admin");
      const row = store!.db.prepare("SELECT pass_hash FROM users WHERE username = 'admin'").get() as { pass_hash: string };
      expect(row.pass_hash.startsWith("scrypt:")).toBe(true);
      expect(store!.authenticate("admin", secret)?.role).toBe("admin");
      expect(store!.authenticate("admin", "not-the-secret")).toBeUndefined();
    } finally {
      store?.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 180_000);

  // R3 P2-1 repair (review comment 5914570744): the D003 single-active admission
  // only guards ONE control-plane DB per deployment. admin.ts permits
  // independently configured CP DBs (ECF_DB_PATH) with a SHARED --db admin DB;
  // AdminStore keeps no exclusive admission and ensureBootstrapAdmin() is a
  // separate hasUsers() empty-read then createUser() insert. Two live real
  // admin processes with DIFFERENT CP DBs therefore genuinely reach the shared
  // fresh admin DB. This fixture drives that exact reachable composition end
  // to end with test-only coordination (fixtures/s001-split-db-race-preload.mjs
  // via `node --import`; production source untouched): both processes must
  // genuinely observe the empty users table before either inserts, then the
  // UNIQUE(username) fail-closed backstop must make the loser exit non-zero
  // before its listener binds and without leaking the bootstrap secret; the
  // winner leaves exactly ONE salted admin, and a later restart without any
  // secret succeeds. Same-CP-DB single-active refusal stays covered by S-T09.
  it("S-T10 (split-CP / shared-admin adversarial race): two real admin processes on different CP DBs share one fresh admin DB — both genuinely observe empty users, exactly one salted admin is persisted, the loser fails closed on UNIQUE(username) before listening with no secret leakage, and a later no-secret restart succeeds", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "ecf-cli-s001-split-"));
    const secret = "S001-split-race-6b19f0a3-never-echo";
    const sharedAdminDb = path.join(tmp, "shared-admin.sqlite");
    // Pre-seed the shared DB's schema only (AdminStore constructor execs the
    // SCHEMA) — zero users, so every S001 freshness precondition still holds.
    // Without this, two simultaneous children can collide on the SCHEMA
    // exec's write lock at the admin.ts fresh-DB probe and kill one process
    // with SQLITE_BUSY before the bootstrap race under test can even start
    // (that collision also fails closed, but it is not the window being
    // exercised here).
    const seedStore = new AdminStore(sharedAdminDb);
    seedStore.close();
    const raceDir = path.join(tmp, "race");
    mkdirSync(raceDir, { recursive: true });
    let root = process.cwd();
    for (let i = 0; i < 10 && !existsSync(path.join(root, "pnpm-workspace.yaml")); i++) root = path.dirname(root);
    const mainTs = path.join(root, "packages", "cli", "src", "main.ts");
    const preload = path.join(root, "packages", "cli", "test", "fixtures", "s001-split-db-race-preload.mjs");
    const baseEnv = {
      ...process.env,
      ECF_ADMIN_BOOTSTRAP_PASSWORD: secret,
      ECF_S001_RACE_DIR: raceDir,
      ECF_S001_RACE_PEERS: "2",
      ALIBABA_CLOUD_ACCESS_KEY_ID: "",
      ALIBABA_CLOUD_ACCESS_KEY_SECRET: "",
      TENCENT_CLOUD_SECRET_ID: "",
      TENCENT_CLOUD_SECRET_KEY: "",
    };
    const spawnAdmin = (args: string[], env: NodeJS.ProcessEnv) => {
      const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, mainTs, "admin", ...args], {
        cwd: tmp,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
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
    };
    const waitFor = async (probe: () => boolean, deadlineMs: number): Promise<boolean> => {
      const deadline = Date.now() + deadlineMs;
      while (Date.now() < deadline) {
        if (probe()) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return probe();
    };
    const portFree = async (port: number): Promise<boolean> => {
      const s = connect({ host: "127.0.0.1", port, timeout: 500 });
      return await new Promise<boolean>((resolve) => {
        s.once("connect", () => { s.destroy(); resolve(false); });
        s.once("timeout", () => { s.destroy(); resolve(true); });
        s.once("error", () => resolve(true));
      });
    };

    // Two real children, each with its OWN control-plane DB (ECF_DB_PATH) so
    // both pass D003 single-active admission independently, but ONE shared
    // fresh admin DB (--db). Explicit, distinct per-run ports (not port 0) so
    // the loser's "no listener on its requested port" is observable and no
    // concurrent suite's winner can be holding it. Symmetric spawn — nothing
    // pre-assigns the winner.
    const [portA, portB] = (await reserveLoopbackPorts(2)) as [number, number];
    const a = spawnAdmin(["--host", "127.0.0.1", "--port", String(portA), "--db", sharedAdminDb], {
      ...baseEnv,
      ECF_DB_PATH: path.join(tmp, "cp-a.sqlite"),
    });
    const b = spawnAdmin(["--host", "127.0.0.1", "--port", String(portB), "--db", sharedAdminDb], {
      ...baseEnv,
      ECF_DB_PATH: path.join(tmp, "cp-b.sqlite"),
    });
    try {
      // The loser (UNIQUE backstop) must exit non-zero while the winner keeps
      // running; whichever exits first is the loser.
      const firstExit = await Promise.race([
        a.exited.then((code) => ({ code, loser: a })),
        b.exited.then((code) => ({ code, loser: b })),
      ]);
      const winner = firstExit.loser === a ? b : a;
      const loserPort = firstExit.loser === a ? portA : portB;
      const winnerPort = firstExit.loser === a ? portB : portA;
      expect(firstExit.code, `expected loser exit non-zero: out=${firstExit.loser.stdout.join("").slice(0, 300)}`).not.toBe(0);
      await firstExit.loser.childClosed;
      await firstExit.loser.stdoutDrained;
      await firstExit.loser.stderrDrained;
      const loserOut = firstExit.loser.stdout.join("");
      const loserErr = firstExit.loser.stderr.join("");
      // fail closed on the deterministic backstop, after genuinely having
      // observed the empty users table through the production read path
      expect(loserErr).toMatch(/UNIQUE constraint failed: users\.username/);
      expect(loserOut).not.toContain("ECF Admin listening on"); // never bound
      expect(loserOut).not.toContain("auth: first boot requires"); // never reached the banner
      expect(await portFree(loserPort)).toBe(true); // loser's requested port stays closed
      expect(`${loserOut}\n${loserErr}`).not.toContain(secret); // no secret leakage

      // Both processes genuinely entered the competition window: two
      // empty-user observations recorded at the production hasUsers() read,
      // and the winning insert only happened after BOTH observations.
      const emptyReads = readdirSync(raceDir).filter((f) => f.startsWith("empty-read-"));
      expect(emptyReads).toHaveLength(2);
      expect(readFileSync(path.join(raceDir, emptyReads[0]!), "utf8")).toMatch(/^n=0 /);
      expect(readFileSync(path.join(raceDir, emptyReads[1]!), "utf8")).toMatch(/^n=0 /);
      const insertedAt = statSync(path.join(raceDir, "inserted.marker")).mtimeMs;
      for (const marker of emptyReads) {
        expect(statSync(path.join(raceDir, marker)).mtimeMs).toBeLessThanOrEqual(insertedAt);
      }

      // Winner: one live listener on its own port; it is the only admin process.
      const booted = await waitFor(() => winner.stdout.join("").includes("ECF Admin listening on") || winner.child.exitCode !== null, 45_000);
      expect(booted, `winner child failed: exit=${winner.child.exitCode} stderr=${winner.stderr.join("").slice(0, 400)}`).toBe(true);
      expect(winner.stdout.join("")).toContain("ECF Admin listening on");
      expect(`${winner.stdout.join("")}\n${winner.stderr.join("")}`).not.toContain(secret);
      const winnerBound = await new Promise<boolean>((resolve) => {
        const s = connect({ host: "127.0.0.1", port: winnerPort, timeout: 2000 });
        s.once("connect", () => { s.destroy(); resolve(true); });
        s.once("timeout", () => { s.destroy(); resolve(false); });
        s.once("error", () => resolve(false));
      });
      expect(winnerBound).toBe(true);
      // orderly shutdown: listener closed, stores closed, D003 lock released
      winner.child.kill("SIGTERM");
      await winner.childClosed;
      await winner.stdoutDrained;
      await winner.stderrDrained;
    } finally {
      a.child.kill("SIGTERM");
      b.child.kill("SIGTERM");
      await Promise.allSettled([a.childClosed, b.childClosed]);
    }

    // Persisted outcome: exactly ONE salted (scrypt) admin in the SHARED DB,
    // authenticating with the original secret and nothing else.
    let store: AdminStore | null = null;
    for (let i = 0; i < 20 && !store; i++) {
      try {
        store = new AdminStore(sharedAdminDb);
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    try {
      expect(store).not.toBeNull();
      const users = store!.listUsers();
      expect(users).toHaveLength(1);
      expect(users[0]?.username).toBe("admin");
      expect(users[0]?.role).toBe("admin");
      const row = store!.db.prepare("SELECT pass_hash FROM users WHERE username = 'admin'").get() as { pass_hash: string };
      expect(row.pass_hash.startsWith("scrypt:")).toBe(true);
      expect(store!.authenticate("admin", secret)?.role).toBe("admin");
      expect(store!.authenticate("admin", "not-the-secret")).toBeUndefined();
    } finally {
      store?.close();
    }

    // Initialized restart WITHOUT any secret (fresh CP DB, shared admin DB):
    // the persisted scrypt admin satisfies the S001 precondition, bootstrap is
    // not rerun, and the successor reaches listen.
    const { ECF_ADMIN_BOOTSTRAP_PASSWORD: _omit, ...restartEnv } = baseEnv;
    void _omit;
    const third = spawnAdmin(["--host", "127.0.0.1", "--port", "0", "--db", sharedAdminDb], {
      ...restartEnv,
      ECF_DB_PATH: path.join(tmp, "cp-restart.sqlite"),
    });
    try {
      const restarted = await waitFor(() => third.stdout.join("").includes("ECF Admin listening on") || third.child.exitCode !== null, 45_000);
      expect(restarted, `restart child failed: exit=${third.child.exitCode} stderr=${third.stderr.join("").slice(0, 400)}`).toBe(true);
      expect(third.stdout.join("")).toContain("ECF Admin listening on");
    } finally {
      third.child.kill("SIGTERM");
      await third.childClosed;
      await third.stdoutDrained;
      await third.stderrDrained;
    }

    rmSync(tmp, { recursive: true, force: true });
  }, 240_000);
});
