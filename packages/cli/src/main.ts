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
};

export const USAGE = `ecf — Ephemeral Compute Fabric CLI (composition root)

Usage: ecf <command> [options]

Control plane / worker:
  serve [--dev] [--config f] [--host h] [--port p]   start the control plane (dev = FakeProvider + local storage)
  agent [-- <agent flags>]                           run a node agent (delegates to @ecf/node-agent; env-driven)
  agent-boot [--node-id n | --lease-id l] [--agent-id a] [--epoch e] [--run]
                                                     sign an agent token from the config secret; print env or --run in-process

Generic Job API (§15):
  submit <file.json> | --spec '<json>' [--cp url] [--token t]   submit a job (idempotent, AC8)
  status <jobId> [--cp url]                                    job status + result
  jobs [--state X]                                             list jobs
  logs <jobId> [--follow] [--after N]                          stream job logs (follow polls 1s)
  cancel <jobId>                                               request cancellation
  artifacts <jobId>                                            list artifacts (sha256, AC10)
  evidence <jobId>                                             placement evidence, §19 (why not the fixed pool, …)

Market data / leases / pool:
  offers --cpu N --mem G [--provider p]... [--region r]... [--billing spot,on_demand]
         [--hours h] [--top 10] [--check-stock] [--json]       ranked offers (spotpick, no control plane)
  leases [--state X] [--cp url]                                list compute leases
  lease-release <leaseId> --reason r                           release a lease (idempotent, §17.6)
  pool list | pool register --node-id X --cpu N --mem G [--arch a] [--region r]

Woodpecker (§14, AC9):
  woodpecker scale [--config f] [--cp url] [--interval ms]     run the queue-driven autoscaler loop

Cloud verification (docs/VERIFICATION.md, live provider calls):
  verify offers --provider aliyun|tencent [--region r] [--cpu 2 --mem 4] [--out dir]
  verify lifecycle --provider aliyun|tencent [--region r] [--instance-type t] [--image-id img]
                   [--ttl-minutes 35] [--billing spot|on_demand] [--yes] [--out dir]
  verify cleanup --provider aliyun|tencent [--deployment d]

Admin backend (management Web UI):
  admin [--config f] [--host h] [--port p] [--db path]                     start the admin backend (login/RBAC/jobs/leases/pool/users/tokens)

Local self-test (AC1 + AC2, no cloud):
  e2e [--keep] [--json]

Global:
  --config <file>    config file (default search: ./ecf.config.json, $ECF_CONFIG)
  --cp <url>         control-plane base URL (default: $ECF_CP_URL or http://<listen.host>:<listen.port>)
  --token <t>        admin token (default: $ECF_ADMIN_TOKEN or config adminToken)
  --json             machine-readable output where supported
  --help             this message

Env: ECF_DEPLOYMENT ECF_HOME_REGION ECF_AGENT_SECRET ECF_ADMIN_TOKEN ECF_DB_PATH
     ECF_STORAGE_ROOT ECF_STORAGE_SCHEME ECF_STORAGE_BUCKET ECF_STORAGE_REGION
     ECF_LISTEN_HOST ECF_LISTEN_PORT ECF_ALLOW_ON_DEMAND
     ECF_PROVIDER_ALIYUN ECF_PROVIDER_TENCENT ECF_PROVIDER_FAKE
     ECF_WOODPECKER_URL ECF_WOODPECKER_TOKEN ECF_WOODPECKER_AGENT_IMAGE
     ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET  TENCENT_CLOUD_ACCESS_KEY_ID/SECRET
`;

function printUsage(ctx: CommandContext): void {
  ctx.stdout(USAGE);
}

export async function runCli(argv: readonly string[], ctx: CommandContext = defaultContext()): Promise<number> {
  const args = [...argv];
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    printUsage(ctx);
    return args.length === 0 ? 2 : 0;
  }
  const command = args[0] as string;
  const rest = args.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    printUsage(ctx);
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
