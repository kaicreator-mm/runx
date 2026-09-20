/**
 * `ecf evidence <jobId>` — GET /v1/jobs/:id/evidence, pretty-printed (§19).
 *
 * Answers the PRD §19 questions directly: why not the fixed pool (rejections
 * grouped by stage), why this region/instance (selected + fallback chain),
 * estimated cost, runtime identity + expected cache hit, storage locality and
 * network budget.
 */
import { parseArgs } from "node:util";
import { fmtNum, makeCpClient, printJson, printKeyValues, usageError } from "../context.ts";
import type { CommandContext } from "../context.ts";
import type { EvidenceWire } from "../http-client.ts";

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
  if (!jobId) throw usageError("evidence requires a job id: ecf evidence <jobId>");
  const { client } = makeCpClient(values, ctx);
  const res = await client.getEvidence(jobId);
  if (values.json) {
    printJson(ctx, res);
    return 0;
  }
  if (res.evidence.length === 0) {
    ctx.stdout(`no placement evidence recorded for job ${jobId} yet`);
    return 0;
  }
  res.evidence.forEach((ev, i) => printEvidence(ctx, ev, i, res.evidence.length));
  return 0;
}

function printEvidence(ctx: CommandContext, ev: EvidenceWire, index: number, total: number): void {
  const d = ev.decision;
  ctx.stdout(`── decision ${index + 1}/${total}  ${d.decision_id}  (attempt ${d.job_attempt}, ${d.at}) ──`);

  // Selected candidate — "where did it run and why this one?"
  if (d.selected === null) {
    ctx.stdout("selected: (none — job requeued, no candidate passed all stages)");
  } else if (d.selected.kind === "fixed_pool") {
    printKeyValues(ctx, [
      ["selected", `fixed_pool node ${d.selected.node_id}`],
      ["  capacity", `${d.selected.vcpu} cpu / ${d.selected.memory_gib} GiB`],
      ["  region", d.selected.region ?? null],
    ]);
  } else {
    const o = d.selected.offer as Record<string, unknown>;
    printKeyValues(ctx, [
      ["selected", `elastic ${String(o["provider"])} ${String(o["instance_type"])} (${d.selected.offer_id})`],
      ["  region/zone", `${String(o["region"])}/${String(o["zone"] ?? "-")}`],
      ["  billing", String(o["billing"])],
      ["  price/h", `${fmtNum(Number(o["price_per_hour"]))} ${String(o["currency"] ?? "")}`],
      ["  interruption", o["interruption_rate"] != null ? `${fmtNum(Number(o["interruption_rate"]) * 100, 2)}% (${String(o["interruption_band"] ?? "-")})` : "-"],
    ]);
  }

  ctx.stdout(`fallback_chain: ${d.fallback_chain.join(" → ") || "(empty)"}`);
  ctx.stdout(`candidates_considered: ${d.candidates_considered}   spec_hash: ${d.spec_hash}`);

  // Rejections grouped by stage — "why NOT the fixed pool / this instance?"
  if (d.rejections.length > 0) {
    ctx.stdout("rejections (by stage):");
    const byStage = new Map<string, { candidate: string; reason: string }[]>();
    for (const r of d.rejections) {
      const list = byStage.get(r.stage) ?? [];
      list.push({ candidate: r.candidate, reason: r.reason });
      byStage.set(r.stage, list);
    }
    for (const [stage, items] of byStage) {
      ctx.stdout(`  ${stage} (${items.length}):`);
      for (const it of items.slice(0, 8)) ctx.stdout(`    - ${it.candidate}: ${it.reason}`);
      if (items.length > 8) ctx.stdout(`    … +${items.length - 8} more`);
    }
  } else {
    ctx.stdout("rejections: (none)");
  }

  if (d.fixed_pool_state) {
    const p = d.fixed_pool_state as Record<string, unknown>;
    ctx.stdout(
      `fixed_pool_state: online=${String(p["online_nodes"])} free_cpu=${fmtNum(Number(p["free_cpu"]))}/${fmtNum(Number(p["total_cpu"]))} free_mem=${fmtNum(Number(p["free_memory_gib"]))}/${fmtNum(Number(p["total_memory_gib"]))}GiB`,
    );
  }
  if (d.storage_locality) {
    const s = d.storage_locality as Record<string, unknown>;
    ctx.stdout(`storage_locality: storage=${String(s["storage_region"] ?? "-")} compute=${String(s["compute_region"] ?? "-")} same_region=${String(s["same_region"])} internal_endpoints=${String(s["internal_endpoints_available"])}`);
  }
  if (d.network) {
    const n = d.network as Record<string, unknown>;
    ctx.stdout(`network: egress_class=${String(n["egress_class"])} max_external_bytes=${n["max_external_bytes"] ?? "-"} est_external_bytes=${n["estimated_external_bytes"] ?? "-"}`);
  }
  if (d.estimated_cost) {
    const c = d.estimated_cost;
    ctx.stdout(`estimated_cost: total=${fmtNum(c["total"])} CNY (compute=${fmtNum(c["compute"])} network=${fmtNum(c["network"])} retry=${fmtNum(c["retry"])})`);
  } else {
    ctx.stdout("estimated_cost: (none)");
  }
  if (d.runtime) {
    ctx.stdout(`runtime: ${d.runtime.image}@${d.runtime.digest}  cache_hit_expected=${d.runtime.cache_hit_expected === null ? "unknown" : String(d.runtime.cache_hit_expected)}`);
  }
  ctx.stdout(`node_image_revision: ${d.node_image_revision ?? "(unpinned)"}`);

  // What actually happened (§19 evidence tail / AC10).
  if (ev.acquire_result) {
    const a = ev.acquire_result as Record<string, unknown>;
    ctx.stdout(`acquire_result: ${String(a["status"])} resource=${String(a["resource_id"] ?? "-")} private_ip=${String(a["private_ip"] ?? "-")} public_ip=${String(a["public_ip"] ?? "none")}`);
  }
  printKeyValues(ctx, [
    ["lease_id", ev.lease_id],
    ["runtime_cache_hit", ev.runtime_cache_hit],
    ["outcome_state", ev.outcome_state],
    ["actual_cost.total", ev.actual_cost ? fmtNum(ev.actual_cost["total"]) : null],
  ]);
  if (ev.actual_network_usage) {
    const u = ev.actual_network_usage as Record<string, unknown>;
    ctx.stdout(`actual_network: external=${String(u["external_bytes"] ?? 0)}B internal=${String(u["internal_bytes"] ?? 0)}B cost=${fmtNum(Number(u["estimated_cost"] ?? 0))}`);
  }
  ctx.stdout("");
}
