/**
 * ecf — ECF command line (composition root, §21 M6).
 *
 * Runnable directly with Node ≥ 24 (native TS stripping, no build step):
 *   node packages/cli/src/main.ts --help
 *
 * Exit codes: 0 success · 1 runtime error · 2 usage/validation error.
 */
import { pathToFileURL } from "node:url";
import { EcfError } from "@ecf/contracts";
import { defaultContext } from "./context.ts";
import type { CommandContext } from "./context.ts";
import { run as serveCmd } from "./commands/serve.ts";
import { run as agentCmd } from "./commands/agent.ts";
import { run as agentBootCmd } from "./commands/agent-boot.ts";
import { run as submitCmd } from "./commands/submit.ts";
import { runStatus, runJobs } from "./commands/status.ts";
import { run as logsCmd } from "./commands/logs.ts";
import { run as cancelCmd } from "./commands/cancel.ts";
import { run as artifactsCmd } from "./commands/artifacts.ts";
import { run as evidenceCmd } from "./commands/evidence.ts";
import { run as offersCmd } from "./commands/offers.ts";
import { runLeases, runLeaseRelease } from "./commands/leases.ts";
import { run as poolCmd } from "./commands/pool.ts";
import { run as woodpeckerCmd } from "./commands/woodpecker.ts";
import { run as verifyCmd } from "./commands/verify.ts";
import { run as e2eCmd } from "./commands/e2e.ts";
import { run as adminCmd } from "./commands/admin.ts";
import { run as mcpCmd } from "./commands/mcp.ts";
import { runV06Config } from "./commands/v06-config.ts";

type CommandFn = (args: string[], ctx: CommandContext) => Promise<number>;

const COMMANDS: Record<string, CommandFn> = {
  serve: serveCmd,
  agent: agentCmd,
  "agent-boot": agentBootCmd,
  submit: submitCmd,
  status: runStatus,
  jobs: runJobs,
  logs: logsCmd,
  cancel: cancelCmd,
  artifacts: artifactsCmd,
  evidence: evidenceCmd,
  offers: offersCmd,
  leases: runLeases,
  "lease-release": runLeaseRelease,
  pool: poolCmd,
  woodpecker: woodpeckerCmd,
  verify: verifyCmd,
  e2e: e2eCmd,
  admin: adminCmd,
  mcp: mcpCmd,
  v06: runV06Config,
};

export const USAGE = `ecf — Ephemeral Compute Fabric

A control plane schedules short-lived jobs onto fixed-pool or spot compute;
node agents run them; jobs, logs, artifacts and evidence survive machine death.

Usage: ecf <command> [options]

Quickstart — one command, then do everything in the browser:
  ecf admin --dev        embedded control plane + web console → http://127.0.0.1:8788
                         first boot: set ECF_ADMIN_BOOTSTRAP_PASSWORD → login as admin
                         → Nodes: start agent → Jobs: submit & watch
  CLI path: ecf serve --dev · ecf submit · ecf logs · ecf status · self-test: ecf e2e

Commands — \`ecf <command> --help\` for options:
  serve                       control plane (--dev = fake provider + local storage)
  agent / agent-boot          run a worker node · mint its token
  submit status jobs logs     generic job API (idempotent submit, logs, artifacts,
  cancel artifacts evidence   placement evidence)
  offers                      spot market data — no control plane needed
  leases lease-release pool   compute inventory (leases & fixed-pool nodes)
  woodpecker scale            queue-driven CI autoscaler loop
  admin                       management web console (http://127.0.0.1:8788)
  mcp                         local authenticated MCP /mcp → real CP services
  verify offers / verify lifecycle / verify cleanup   live cloud checks (REAL cost!)
  e2e                         local end-to-end self-test (fixed pool + spot overflow)
  v06                         v0.6 truthful operator config/capability projection

Global: --config <file> · --cp <url> · --token <t> · --json
More:   docs/USAGE.md (jobs & JobSpec) · docs/OPERATIONS.md (deploy, config, env vars)
`;

/** Per-command help: the flags and examples trimmed out of the global usage. */
export const COMMAND_HELP: Record<string, string> = {
  serve: `ecf serve — start the control plane

  ecf serve [--dev] [--host h] [--port p] [--config f]

  --dev    all-local mode: FakeProvider + local file storage, no cloud account
  --host   listen host (default 127.0.0.1; env ECF_LISTEN_HOST)
  --port   listen port (default 8787; env ECF_LISTEN_PORT)

Real providers (aliyun/tencent) are enabled via config/env — docs/OPERATIONS.md.`,
  agent: `ecf agent — run a node agent (worker)

  ecf agent [-- <agent flags>]

Delegates to @ecf/node-agent and is env-driven (ECF_AGENT_SECRET, ECF_CP_URL, …).
Use \`ecf agent-boot\` to mint the token from the config secret. docs/OPERATIONS.md.`,
  "agent-boot": `ecf agent-boot — sign an agent token from the config secret

  ecf agent-boot --node-id n | --lease-id l [--agent-id a] [--epoch e] [--run]

Prints the env vars an agent needs; --run launches it in-process.`,
  submit: `ecf submit — submit a job (idempotent via job.idempotency_key)

  ecf submit <file.json> | --spec '<json>' [--cp url] [--token t]

Same idempotency key twice = same job (no duplicate execution). JobSpec
reference: docs/USAGE.md.`,
  status: `ecf status <jobId> [--cp url] — job state, result and timing`,
  jobs: `ecf jobs [--state X] [--cp url] — list jobs`,
  logs: `ecf logs <jobId> [--follow] [--after N] — stream job logs (--follow polls 1s)`,
  cancel: `ecf cancel <jobId> — request cancellation (cooperative)`,
  artifacts: `ecf artifacts <jobId> [--cp url] — list artifacts with sha256`,
  evidence: `ecf evidence <jobId> [--cp url] — placement evidence: why this machine, spec and cost`,
  offers: `ecf offers — rank spot/on-demand offers (standalone, no control plane)

  ecf offers --cpu N --mem G [--provider p]... [--region r]...
             [--billing spot,on_demand] [--hours h] [--top 10]
             [--check-stock] [--json]`,
  leases: `ecf leases [--state X] [--cp url] — list compute leases`,
  "lease-release": `ecf lease-release <leaseId> --reason r — release a lease (idempotent)`,
  pool: `ecf pool — fixed-pool node inventory

  ecf pool list
  ecf pool register --node-id X --cpu N --mem G [--arch a] [--region r]`,
  woodpecker: `ecf woodpecker scale — run the queue-driven autoscaler loop (§14)

  ecf woodpecker scale [--config f] [--cp url] [--interval ms]`,
  verify: `ecf verify — live cloud verification (REAL provider calls, may incur cost)

  ecf verify offers    --provider aliyun|tencent [--region r] [--cpu 2 --mem 4] [--out dir]
  ecf verify lifecycle --provider aliyun|tencent [--region r] [--instance-type t]
                       [--image-id img] [--ttl-minutes 35] [--billing spot|on_demand]
                       [--yes] [--out dir]
  ecf verify cleanup   --provider aliyun|tencent [--deployment d]

Checklist and report format: docs/VERIFICATION.md.`,
  e2e: `ecf e2e — local end-to-end self-test (fixed pool + elastic overflow, AC1+AC2)

  ecf e2e [--keep] [--json]      # --keep preserves workdirs for debugging`,
  v06: `ecf v06 — v0.6 operator config and truthful capability projection\n\n  ecf v06 [--config f] [--json] [--visibility private|authenticated|public] [--confirm-public]\n\nConfiguration never implies qualification; missing evidence remains BLOCKED_MISSING_EVIDENCE/UNKNOWN.`,
  mcp: `ecf mcp — local operator-only MCP Streamable HTTP facade\n\n  ECF_MCP_TOKEN=<protected-base64url> ecf mcp [--config f] [--port N] [--dev]\n  Requires a v0.6 deployment-effective tenant and bound real CP command service.\n  Bind is always loopback; missing/invalid token fails closed.\n  HTTP application HMAC secrets and cloud credentials never cross MCP.`,
  admin: `ecf admin — management web console

  ecf admin [--dev] [--config f] [--host h] [--port p] [--db path]

--dev embeds the control plane in one process and adds the Nodes page
(start/stop in-process worker agents) and the Selftest page — the whole
platform operable from the browser. Elastic providers are REAL clouds when
ALIBABA_CLOUD_*/TENCENT_CLOUD_* credentials are in env (aliyun/tencent);
FakeProvider (simulated elastic) is only the fallback without credentials.
Fixed-pool nodes always execute jobs for real.
Default http://127.0.0.1:8788 — first boot REQUIRES a non-empty
ECF_ADMIN_BOOTSTRAP_PASSWORD to create the admin account (fail-closed: without
it the console refuses to start; the value is never printed or stored).`,
};

function printUsage(ctx: CommandContext): void {
  ctx.stdout(USAGE);
}

function printCommandHelp(command: string, ctx: CommandContext): boolean {
  const help = COMMAND_HELP[command];
  if (help) ctx.stdout(help);
  return help !== undefined;
}

export async function runCli(argv: readonly string[], ctx: CommandContext = defaultContext()): Promise<number> {
  const args = [...argv];
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    printUsage(ctx);
    return args.length === 0 ? 2 : 0;
  }
  if (args[0] === "help") {
    const cmd = args[1] as string | undefined;
    if (!cmd) {
      printUsage(ctx);
      return 0;
    }
    if (COMMANDS[cmd]) {
      if (!printCommandHelp(cmd, ctx)) printUsage(ctx);
      return 0;
    }
    ctx.stderr(`unknown command: ${cmd}`);
    ctx.stderr("run `ecf --help` for usage");
    return 2;
  }
  const command = args[0] as string;
  const rest = args.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    if (!printCommandHelp(command, ctx)) printUsage(ctx);
    return 0;
  }
  const fn = COMMANDS[command];
  if (!fn) {
    ctx.stderr(`unknown command: ${command}`);
    ctx.stderr("run `ecf --help` for usage");
    return 2;
  }
  try {
    return await fn(rest, ctx);
  } catch (err) {
    if (err instanceof EcfError) {
      ctx.stderr(`error [${err.code}]: ${err.message}`);
      if (err.code === "validation" || err.code === "not_found") return 2;
      return 1;
    }
    ctx.stderr(`error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    return 1;
  }
}

// Direct execution guard (`node packages/cli/src/main.ts`); imports stay side-effect free.
const invokedDirectly = typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
      // Exit promptly on failure; on success let open handles (serve/agent
      // timers, listening sockets) keep the process alive naturally.
      if (code !== 0) process.exit(code);
    },
    (err: unknown) => {
      console.error("[ecf] fatal:", err);
      process.exit(1);
    },
  );
}
