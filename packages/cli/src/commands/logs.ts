/**
 * `ecf logs <jobId> [--follow] [--after N]` — GET /v1/jobs/:id/logs?after_seq=
 * Follow mode polls every 1s and exits once the job reaches a terminal state.
 */
import { parseArgs } from "node:util";
import { isTerminalJobState } from "@ecf/contracts";
import type { JobState } from "@ecf/contracts";
import { makeCpClient, usageError } from "../context.ts";
import type { CommandContext } from "../context.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      cp: { type: "string" },
      token: { type: "string" },
      config: { type: "string" },
      follow: { type: "boolean", default: false },
      after: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const jobId = positionals[0];
  if (!jobId) throw usageError("logs requires a job id: ecf logs <jobId> [--follow]");
  const { client } = makeCpClient(values, ctx);

  let afterSeq = values.after !== undefined ? Number(values.after) : -1;
  if (!Number.isInteger(afterSeq)) throw usageError(`--after must be an integer, got: ${values.after}`);

  const drain = async (): Promise<boolean> => {
    const res = await client.getLogs(jobId, afterSeq >= 0 ? afterSeq : undefined);
    for (const l of res.logs) {
      if (values.json) ctx.stdout(JSON.stringify(l));
      else ctx.stdout(`[${String(l.seq).padStart(4, " ")}] ${l.stream.padEnd(6, " ")} ${l.text}`);
      if (l.seq > afterSeq) afterSeq = l.seq;
    }
    return res.logs.length > 0;
  };

  await drain();
  if (!values.follow) return 0;

  // Poll until the job is terminal and no new lines arrive (§15).
  for (;;) {
    const status = await client.getJob(jobId);
    const more = await drain();
    if (isTerminalJobState(status.job.state as JobState) && !more) return 0;
    await sleep(1000);
  }
}
