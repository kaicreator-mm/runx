/**
 * `ecf submit <file> | --spec '<json>'` — POST /v1/jobs (§15, §21 M6).
 * Idempotency (AC8) lives server-side: replays return the existing job.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { EcfError, JobSpecSchema } from "@ecf/contracts";
import { makeCpClient, printJson, usageError } from "../context.ts";
import type { CommandContext } from "../context.ts";

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      cp: { type: "string" },
      token: { type: "string" },
      config: { type: "string" },
      file: { type: "string" },
      spec: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const file = values.file ?? positionals[0];
  if (!file && !values.spec) {
    throw usageError("submit requires a job spec file positional (or --file) or inline --spec '<json>'");
  }
  if (file && values.spec) throw usageError("submit takes either a file or --spec, not both");

  let raw: unknown;
  if (values.spec) {
    try {
      raw = JSON.parse(values.spec);
    } catch (err) {
      throw new EcfError("validation", `--spec is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    const p = path.resolve(file as string);
    let text: string;
    try {
      text = readFileSync(p, "utf8");
    } catch (err) {
      throw new EcfError("not_found", `cannot read job spec ${p}: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new EcfError("validation", `${p} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Fail fast locally with a readable message; the server re-validates.
  const parsed = JobSpecSchema.safeParse(raw);
  if (!parsed.success) {
    throw new EcfError("validation", `invalid JobSpec: ${parsed.error.message}`, parsed.error.issues);
  }

  const { client } = makeCpClient(values, ctx);
  const res = await client.submitJob(parsed.data);
  if (values.json) {
    printJson(ctx, res);
    return 0;
  }
  ctx.stdout(`job_id:  ${res.job.job_id}`);
  ctx.stdout(`state:   ${res.job.state}`);
  ctx.stdout(`attempt: ${res.job.attempt}`);
  ctx.stdout(res.created ? "(created)" : "(replay of existing job — idempotency key matched, AC8)");
  return 0;
}
