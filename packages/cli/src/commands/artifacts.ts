/**
 * `ecf artifacts <jobId>` — GET /v1/jobs/:id/artifacts (§15; sha256 per AC10).
 */
import { parseArgs } from "node:util";
import { makeCpClient, printJson, printTable, usageError } from "../context.ts";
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
  if (!jobId) throw usageError("artifacts requires a job id: ecf artifacts <jobId>");
  const { client } = makeCpClient(values, ctx);
  const res = await client.getArtifacts(jobId);
  if (values.json) {
    printJson(ctx, res);
    return 0;
  }
  printTable(
    ctx,
    ["ID", "KIND", "URI", "SIZE", "SHA256"],
    res.artifacts.map((a) => [a.id, a.kind, a.uri, a.size_bytes, a.sha256 ? `${a.sha256.slice(0, 16)}…` : null]),
  );
  return 0;
}
