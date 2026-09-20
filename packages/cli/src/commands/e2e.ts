/**
 * `ecf e2e [--keep] [--json]` — local full-loop self-test (AC1 + AC2 vertical
 * slice): control plane + fixed pool node agent + elastic overflow via
 * FakeProvider, all in-process on localhost. Same runner as test/e2e.test.ts.
 */
import { parseArgs } from "node:util";
import { runE2e } from "../e2e.ts";
import { formatTable, printJson } from "../context.ts";
import type { CommandContext } from "../context.ts";

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      keep: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  const result = await runE2e({ keep: values.keep, log: (s) => ctx.stdout(s) });

  if (values.json) {
    printJson(ctx, result);
  } else {
    ctx.stdout("");
    ctx.stdout(formatTable(["CHECK", "PASS", "DETAIL"], result.checks.map((c) => [c.name, c.pass ? "yes" : "NO", c.detail])));
    const passed = result.checks.filter((c) => c.pass).length;
    ctx.stdout("");
    ctx.stdout(`e2e: ${result.pass ? "PASS" : "FAIL"} — ${passed}/${result.checks.length} checks (job1=${result.job1Id ?? "-"} job2=${result.job2Id ?? "-"} lease=${result.leaseId ?? "-"})`);
  }
  return result.pass ? 0 : 1;
}
