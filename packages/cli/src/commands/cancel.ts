/**
 * `ecf cancel <jobId>` — POST /v1/jobs/:id/cancel (§15).
 * Queued/Placing jobs die immediately; running jobs are cancelled via the
 * gateway heartbeat path (drain + release).
 */
import { parseArgs } from "node:util";
import { makeCpClient, printJson, usageError } from "../context.ts";
import type { CommandContext } from "../context.ts";

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      cp: { type: "string" },
      token: { type: "string" },
      config: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const jobId = positionals[0];
  if (!jobId) throw usageError("cancel requires a job id: ecf cancel <jobId>");
  const { client } = makeCpClient(values, ctx);
  const res = await client.cancelJob(jobId);
  if (values.json) {
    printJson(ctx, res);
  } else {
    ctx.stdout(`job ${jobId}: cancel requested — state now ${res.job.state}`);
  }
  return 0;
}
