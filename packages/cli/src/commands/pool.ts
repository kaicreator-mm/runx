/**
 * `ecf pool list` / `ecf pool register --node-id X --cpu N --mem G [--arch] [--region]`
 * Fixed pool administration (§8.1); register is admin-token gated server-side.
 */
import { parseArgs } from "node:util";
import { fmtNum, makeCpClient, printJson, printTable, usageError } from "../context.ts";
import type { CommandContext } from "../context.ts";

const CP_FLAGS = {
  cp: { type: "string" },
  token: { type: "string" },
  config: { type: "string" },
  json: { type: "boolean", default: false },
} as const;

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return list(rest, ctx);
    case "register":
      return register(rest, ctx);
    default:
      throw usageError(`unknown pool subcommand: ${sub ?? "(missing)"} — expected: list | register`);
  }
}

async function list(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({ args, options: CP_FLAGS, allowPositionals: false });
  const { client } = makeCpClient(values, ctx);
  const res = await client.poolNodes();
  if (values.json) {
    printJson(ctx, res);
    return 0;
  }
  printTable(
    ctx,
    ["NODE_ID", "STATUS", "ARCH", "CPU (free/total)", "MEM GiB (free/total)", "REGION", "AGENT_ID", "LAST_HEARTBEAT"],
    res.nodes.map((n) => [
      n.node_id,
      n.status,
      n.arch,
      `${fmtNum(n.cpu_total - n.cpu_allocated)}/${n.cpu_total}`,
      `${fmtNum(n.memory_gib_total - n.memory_gib_allocated)}/${n.memory_gib_total}`,
      n.region,
      n.agent_id,
      n.last_heartbeat,
    ]),
  );
  const s = res.state;
  ctx.stdout(`pool: online=${s.online_nodes} free_cpu=${fmtNum(s.free_cpu)}/${fmtNum(s.total_cpu)} free_mem=${fmtNum(s.free_memory_gib)}/${fmtNum(s.total_memory_gib)}GiB (at ${s.at})`);
  return 0;
}

async function register(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      ...CP_FLAGS,
      "node-id": { type: "string" },
      cpu: { type: "string" },
      mem: { type: "string" },
      arch: { type: "string" },
      region: { type: "string" },
      name: { type: "string" },
      isolation: { type: "string" },
    },
    allowPositionals: false,
  });
  if (!values["node-id"]) throw usageError("pool register requires --node-id");
  if (!values.cpu || !values.mem) throw usageError("pool register requires --cpu N and --mem G");
  const cpu = Number(values.cpu);
  const mem = Number(values.mem);
  if (!Number.isInteger(cpu) || cpu < 1) throw usageError(`--cpu must be a positive integer, got: ${values.cpu}`);
  if (!(mem > 0)) throw usageError(`--mem must be a positive number, got: ${values.mem}`);

  const { client, target } = makeCpClient(values, ctx);
  const body: Record<string, unknown> = {
    node_id: values["node-id"],
    name: values.name ?? values["node-id"],
    arch: values.arch ?? "x86_64",
    isolation: values.isolation ?? "trusted_pool",
    cpu_total: cpu,
    memory_gib_total: mem,
    region: values.region ?? target.config.homeRegion,
  };
  const res = await client.registerPoolNode(body);
  if (values.json) {
    printJson(ctx, res);
  } else {
    ctx.stdout(`registered pool node ${res.node.node_id} (${String(res.node.cpu_total)}cpu/${String(res.node.memory_gib_total)}GiB ${String(res.node.arch)} ${String(res.node.region ?? "")})`);
  }
  return 0;
}
