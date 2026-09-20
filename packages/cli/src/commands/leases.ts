/**
 * `ecf leases [--state X]` — GET /v1/leases, and
 * `ecf lease-release <id> --reason r` — POST /v1/leases/:id/release.
 *
 * Release is idempotent (§17.6/AC8): not_found counts as success server-side.
 * NOTE: the release endpoint is part of the woodpecker integration surface
 * (GET/POST /v1/woodpecker/leases + POST /v1/leases/:id/release).
 */
import { parseArgs } from "node:util";
import { makeCpClient, printJson, printTable, usageError } from "../context.ts";
import type { CommandContext } from "../context.ts";

const CP_FLAGS = {
  cp: { type: "string" },
  token: { type: "string" },
  config: { type: "string" },
  json: { type: "boolean", default: false },
} as const;

export async function runLeases(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({ args, options: { ...CP_FLAGS, state: { type: "string" } }, allowPositionals: false });
  const { client } = makeCpClient(values, ctx);
  const res = await client.listLeases(values.state);
  if (values.json) {
    printJson(ctx, res);
    return 0;
  }
  printTable(
    ctx,
    ["LEASE_ID", "PROVIDER", "STATE", "EPOCH", "RESOURCE_ID", "REGION", "BILLING", "EXPIRES_AT", "IDLE_UNTIL"],
    res.leases.map((l) => [l.lease_id, l.provider, l.state, l.epoch, l.resource_id, l.region, l.billing, l.expires_at, l.idle_until]),
  );
  return 0;
}

export async function runLeaseRelease(args: string[], ctx: CommandContext): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { ...CP_FLAGS, reason: { type: "string" } },
    allowPositionals: true,
  });
  const leaseId = positionals[0];
  if (!leaseId) throw usageError("lease-release requires a lease id: ecf lease-release <leaseId> --reason <r>");
  const reason = values.reason;
  if (!reason) throw usageError("lease-release requires --reason");
  const { client } = makeCpClient(values, ctx);
  const res = await client.releaseLease(leaseId, reason);
  if (values.json) {
    printJson(ctx, res ?? { released: leaseId });
  } else {
    ctx.stdout(`lease ${leaseId}: release requested (${reason})`);
  }
  return 0;
}
