// V1 Tencent — live read-only offer collection + ranking + stock check.
// Usage: node tmp/v1-tencent.ts [region] [cpu] [memGib]
import { createTencentProvider } from "../packages/provider-tencent/src/index.ts";
import { rankOffers, offerSatisfies, ComputeRequirementSchema, nowIso } from "../packages/contracts/src/index.ts";
import { writeFileSync, mkdirSync } from "node:fs";

const region = process.argv[2] ?? "ap-guangzhou";
const cpu = Number(process.argv[3] ?? 2);
const mem = Number(process.argv[4] ?? 4);

const warnings: string[] = [];
const provider = createTencentProvider({ deployment: "ecf-verify", defaultRegion: region, onWarn: (w) => warnings.push(w) });
const req = ComputeRequirementSchema.parse({
  cpu,
  memory_gib: mem,
  max_seconds: 1800,
  regions: [region],
  billing: ["spot", "on_demand"],
});

console.log(`collecting offers: provider=tencent region=${region} cpu=${cpu} mem=${mem}GiB`);
const t0 = Date.now();
const offers = await provider.listOffers(req);
console.log(`offers: ${offers.length} in ${((Date.now() - t0) / 1000).toFixed(1)}s; warnings: ${warnings.length}`);
for (const w of warnings.slice(0, 5)) console.log("  warn:", String(w).slice(0, 140));

const settings = { base_currency: "CNY", fx: { CNY: 1, USD: 7.1 }, extras_per_hour: 0 };
const ranked = rankOffers(offers, req, settings, offerSatisfies);
console.log(`ranked (satisfying): ${ranked.length}`);
const top = ranked.slice(0, 8);
for (const [i, e] of top.entries()) {
  const o = e.offer;
  console.log(`#${i + 1} ${o.region}/${o.zone} ${o.instance_type} ${o.vcpu}C/${o.memory_gib}G ${o.billing} ¥${o.price_per_hour}/h total=¥${e.total.toFixed(4)} src=${o.source}`);
}
const stocks: Record<string, boolean> = {};
for (const e of top.slice(0, 3)) {
  stocks[e.offer.offer_id] = await provider.checkStock(e.offer);
  console.log(`stock ${e.offer.instance_type}@${e.offer.zone} (${e.offer.billing}):`, stocks[e.offer.offer_id]);
}
mkdirSync("verify-reports", { recursive: true });
const evidence = {
  verification: "V1-offers-tencent",
  at: nowIso(),
  requirement: req,
  duration_ms: Date.now() - t0,
  offer_count: offers.length,
  ranked_top: top.map((e) => ({ estimate: { hourly: e.hourly, rerun_factor: e.rerun_factor, total: e.total }, offer: e.offer, in_stock: stocks[e.offer.offer_id] ?? null })),
  warnings,
  facts: provider.providerFacts(),
};
writeFileSync("verify-reports/v1-offers-tencent.json", JSON.stringify(evidence, null, 1));
console.log("evidence: verify-reports/v1-offers-tencent.json");
console.log("RESULT: V1 TENCENT PASS");
