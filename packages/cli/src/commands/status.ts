/**
 * `ecf status <jobId>` and `ecf jobs [--state X]` — GET /v1/jobs/:id, /v1/jobs.
 */
import { parseArgs } from "node:util";
import { fmtNum, makeCpClient, printJson, printKeyValues, printTable, usageError } from "../context.ts";
import type { CommandContext } from "../context.ts";

const CP_FLAGS = {
  cp: { type: "string" },
  token: { type: "string" },
  config: { type: "string" },
  json: { type: "boolean", default: false },
} as const;

export async function runStatus(args: string[], ctx: CommandContext): Promise<number> {
  const { values, positionals } = parseArgs({ args, options: CP_FLAGS, allowPositionals: true });
  const jobId = positionals[0];
  if (!jobId) throw usageError("status requires a job id: ecf status <jobId>");
  const { client } = makeCpClient(values, ctx);
  const res = await client.getJob(jobId);
  if (values.json) {
    printJson(ctx, res);
    return 0;
  }
  const j = res.job;
  printKeyValues(ctx, [
    ["job_id", j.job_id],
    ["state", j.state],
    ["attempt", j.attempt],
    ["lease_id", j.lease_id],
    ["placement_id", j.placement_id],
    ["cancel_requested", j.cancel_requested],
    ["created_at", j.created_at],
    ["queued_at", j.queued_at],
    ["started_at", j.started_at],
    ["finished_at", j.finished_at],
    ["last_error", j.last_error],
  ]);
  if (j.result) {
    ctx.stdout("");
    printKeyValues(ctx, [
      ["result.state", j.result.state],
      ["result.exit_code", j.result.exit_code],
      ["result.message", j.result.message],
      ["result.attempts", j.result.attempts],
      ["result.cost.total", j.result.cost ? fmtNum(j.result.cost.total) : null],
      ["result.artifacts", j.result.artifacts.length],
    ]);
  }
  if (res.evidence_ids.length > 0) {
    ctx.stdout("");
    ctx.stdout(`evidence: ${res.evidence_ids.join(", ")}  (ecf evidence ${j.job_id})`);
  }
  return 0;
}

export async function runJobs(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { ...CP_FLAGS, state: { type: "string" } },
    allowPositionals: false,
  });
  const { client } = makeCpClient(values, ctx);
  const res = await client.listJobs(values.state);
  if (values.json) {
    printJson(ctx, res);
    return 0;
  }
  printTable(
    ctx,
    ["JOB_ID", "STATE", "ATT", "LEASE_ID", "CREATED", "FINISHED"],
    res.jobs.map((j) => [j.job_id, j.state, j.attempt, j.lease_id, j.created_at, j.finished_at]),
  );
  return 0;
}
