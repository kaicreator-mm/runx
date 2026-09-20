// V2 — LIVE lease lifecycle verification (Aliyun / Tencent).
// Creates ONE real spot/on-demand instance, exercises the full lease contract,
// releases it, and records step-by-step evidence. Cost: minutes of a tiny instance.
//
// Usage: node tmp/v2-lifecycle.ts --provider aliyun|tencent [--yes] [--ttl-minutes 35]
//        [--instance-type T] [--zone Z] [--image-id IMG]
import { createAliyunProvider } from "../packages/provider-aliyun/src/index.ts";
import { createTencentProvider } from "../packages/provider-tencent/src/index.ts";
import {
  ComputeRequirementSchema,
  offerSatisfies,
  rankOffers,
  managedLabels,
  nowIso,
  deterministicAcquireToken,
  releaseSucceeded,
} from "../packages/contracts/src/index.ts";
import type { ComputeLease, ComputeOffer, LaunchSpec, Provider } from "../packages/contracts/src/index.ts";
import { writeFileSync, mkdirSync } from "node:fs";

// --- args ---
const args = process.argv.slice(2);
const get = (name: string, dflt?: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const providerName = get("provider") ?? "";
if (providerName !== "aliyun" && providerName !== "tencent") {
  console.error("usage: --provider aliyun|tencent [--yes] [--ttl-minutes N] [--instance-type T] [--zone Z] [--image-id IMG]");
  process.exit(2);
}
const confirmed = args.includes("--yes");
const ttlMinutes = Number(get("ttl-minutes", "35"));
const forcedType = get("instance-type");
const forcedZone = get("zone");
if (ttlMinutes > 60) {
  console.error("cost guard: --ttl-minutes must be <= 60");
  process.exit(2);
}

// --- infra per provider (from docs/INFRA.md) ---
const INFRA: Record<string, { region: string; image: string; subnet?: string; sg?: string; diskGib: number }> = {
  aliyun: {
    region: get("region") ?? process.env.ECF_ALIYUN_REGION ?? "cn-hangzhou",
    image: get("image-id") ?? "ubuntu_24_04_x64_20G_alibase_20260916.vhd",
    subnet: get("subnet-id") ?? process.env.ECF_ALIYUN_SUBNET ?? "vsw-bp1rmkr2o6uvz6bf3c4jl",
    sg: get("sg-id") ?? process.env.ECF_ALIYUN_SG ?? "sg-bp167v1t8334z41qr54h",
    diskGib: 20,
  },
  tencent: {
    region: get("region") ?? process.env.ECF_TENCENT_REGION ?? "ap-guangzhou",
    image: get("image-id") ?? "img-mmytdhbn", // Ubuntu 24.04
    subnet: get("subnet-id") ?? process.env.ECF_TENCENT_SUBNET ?? "",
    vpc: get("vpc-id") ?? process.env.ECF_TENCENT_VPC ?? "",
    sg: get("sg-id") ?? process.env.ECF_TENCENT_SG ?? "",
    diskGib: 50, // CVM CLOUD_PREMIUM minimum
  },
};
const infra = INFRA[providerName] as (typeof INFRA)["aliyun"];

const DEPLOYMENT = "ecf-verify";
const evidence: Array<{ step: string; at: string; pass: boolean | null; detail: string }> = [];
function record(step: string, pass: boolean | null, detail: string) {
  evidence.push({ step, at: nowIso(), pass, detail });
  console.log(`[${pass === null ? "info" : pass ? "PASS" : "FAIL"}] ${step}: ${detail}`);
}
function save() {
  mkdirSync("verify-reports", { recursive: true });
  writeFileSync(
    `verify-reports/v2-lifecycle-${providerName}.json`,
    JSON.stringify({ verification: `V2-lifecycle-${providerName}`, deployment: DEPLOYMENT, ttl_minutes: ttlMinutes, steps: evidence, finished_at: nowIso() }, null, 1),
  );
}

const provider: Provider =
  providerName === "aliyun"
    ? createAliyunProvider({ deployment: DEPLOYMENT, defaultRegion: infra.region })
    : createTencentProvider({ deployment: DEPLOYMENT, defaultRegion: infra.region, onWarn: (w) => record("provider-warning", null, String(w).slice(0, 200)) });

let lease: ComputeLease | undefined;
let acquiredResourceId: string | undefined;

async function main() {
  // 0. offer selection
  const req = ComputeRequirementSchema.parse({
    cpu: 2, memory_gib: 4, max_seconds: 1800, regions: [infra.region],
    billing: ["spot", "on_demand"], interruptible: true,
  });
  record("collect-offers", null, `region=${infra.region} cpu=2 mem=4`);
  const offers = await provider.listOffers(req);
  const settings = { base_currency: "CNY", fx: { CNY: 1, USD: 7.1 }, extras_per_hour: 0 };
  let ranked = rankOffers(offers, req, settings, offerSatisfies);
  if (forcedType) ranked = ranked.filter((e) => e.offer.instance_type === forcedType);
  if (forcedZone) ranked = ranked.filter((e) => e.offer.zone === forcedZone);
  // prefer spot, then in-stock
  const spotFirst = [...ranked.filter((e) => e.offer.billing === "spot"), ...ranked.filter((e) => e.offer.billing !== "spot")];
  record("offers-collected", null, `${offers.length} offers, ${ranked.length} ranked, forced type=${forcedType ?? "-"} zone=${forcedZone ?? "-"}`);
  let chosen: ComputeOffer | undefined;
  for (const e of spotFirst.slice(0, 10)) {
    const inStock = await provider.checkStock(e.offer);
    record("stock-check", null, `${e.offer.instance_type}@${e.offer.zone} ${e.offer.billing} ¥${e.offer.price_per_hour}/h → ${inStock}`);
    if (inStock) { chosen = e.offer; break; }
  }
  if (!chosen) throw new Error("no in-stock offer found among top 10");

  const estCost = (chosen.price_per_hour * ttlMinutes) / 60;
  record("selected", null, `${chosen.instance_type}@${chosen.zone} ${chosen.billing} est ≤ ¥${estCost.toFixed(3)} for ${ttlMinutes}min`);
  if (!confirmed) {
    console.log(`\nCOST GUARD: this will create a REAL ${chosen.billing} instance (est ≤ ¥${estCost.toFixed(3)}). Re-run with --yes to proceed.`);
    save();
    process.exit(3);
  }

  // 1. write-ahead lease (§17.1)
  const leaseId = `verify-${providerName}-${Date.now()}`;
  const expires = new Date(Date.now() + ttlMinutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  lease = {
    lease_id: leaseId, tenant: "verify", epoch: 1, provider: providerName, account: "",
    resource_class: "elastic", resource_id: null, region: infra.region, zone: chosen.zone,
    failure_domain: null, isolation: "vm",
    enforcement: providerName === "aliyun" ? "provider_ttl" : "both",
    billing: chosen.billing, expires_at: expires, idle_until: null, interruptible: true,
    idempotency_key: leaseId, node_image: { revision_id: "verify-public-image", provider_image_id: infra.image },
    offer: chosen, state: "Acquiring",
    created_at: nowIso(), updated_at: nowIso(), last_error: null,
  };
  record("write-ahead-lease", true, `lease=${leaseId} state=Acquiring token=${deterministicAcquireToken(leaseId, 1)} (deterministic)`);

  // 2. launch spec — PRIVATE worker (§10.1)
  const spec: LaunchSpec = {
    region: infra.region, zone: chosen.zone, instance_type: chosen.instance_type,
    billing: chosen.billing, arch: "x86_64", isolation: "vm",
    node_image: lease.node_image, system_disk_gib: infra.diskGib,
    network: { public_ip: false, vpc_id: ("vpc" in infra ? (infra as any).vpc || null : null), subnet_id: infra.subnet || null, security_group_id: infra.sg || null, egress_class: "registries", egress_gateway: null },
    key_pair_name: null, user_data: null, ttl_minutes: ttlMinutes,
    labels: managedLabels({ deployment: DEPLOYMENT, leaseId, tenant: "verify", purpose: "v2-lifecycle", expiresAt: expires }),
    purpose: "v2-lifecycle",
  };
  if (providerName === "tencent" && (!infra.subnet || !infra.sg || !(infra as any).vpc)) throw new Error("tencent requires vpc+subnet+sg (set ECF_TENCENT_VPC / ECF_TENCENT_SUBNET / ECF_TENCENT_SG)");

  // 3. acquire
  const t0 = Date.now();
  const acq1 = await provider.acquire(lease, spec);
  record("acquire", acq1.status === "acquired" || acq1.status === "already_exists", `status=${acq1.status} resource=${acq1.resource_id ?? "-"} msg=${acq1.message ?? "-"} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (acq1.status !== "acquired" && acq1.status !== "already_exists") throw new Error(`acquire failed: ${acq1.message}`);
  acquiredResourceId = acq1.resource_id ?? undefined;
  lease.resource_id = acquiredResourceId ?? null;

  // 4. idempotent re-acquire (AC8)
  const acq2 = await provider.acquire(lease, spec);
  const idempotentOk = acq2.status === "already_exists" || (acq2.status === "acquired" && acq2.resource_id === acquiredResourceId);
  record("acquire-idempotent", idempotentOk, `second acquire status=${acq2.status} resource=${acq2.resource_id ?? "-"} msg=${(acq2.message ?? "-").slice(0, 260)}`);

  // 5. managed-resource count for this lease (no duplicate)
  const managed = await (provider as any).listManaged(DEPLOYMENT, infra.region);
  const mine = (managed as any[]).filter((r) => r.labels?.["ecf:lease"] === leaseId);
  record("no-duplicate-instance", mine.length === 1, `listManaged total=${managed.length} for-lease=${mine.length}`);

  // 6. observe until running (private IP, NO public IP — AC3)
  let obs: any;
  const tObserve = Date.now();
  for (let i = 0; i < 60; i++) {
    obs = await provider.observe(lease);
    if (obs.status === "running") break;
    if (obs.status === "not_found" && i > 6) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
  record("observe-running", obs?.status === "running", `status=${obs?.status} private_ip=${obs?.private_ip ?? "-"} public_ip=${obs?.public_ip ?? "none"} in ${((Date.now() - tObserve) / 1000).toFixed(0)}s`);
  record("private-worker", obs?.status === "running" && !!obs?.private_ip && !obs?.public_ip, `private_ip=${obs?.private_ip ?? "-"} public_ip=${obs?.public_ip ?? "(none)"} — §10.1/AC3 requires NO public IPv4`);

  // 7. renew (deadman extension §17.4)
  const newExpiry = new Date(Date.now() + (ttlMinutes + 30) * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const ren = await provider.renew(lease, newExpiry);
  record("renew", ren.status === "renewed" || (providerName === "tencent" && ren.status === "unsupported"), `status=${ren.status} expires=${ren.expires_at ?? newExpiry} msg=${ren.message ?? "-"}${ren.status === "unsupported" ? " (documented tencent deviation — sweeper backstop)" : ""}`);

  // 8. release (idempotent §17.6 / AC8)
  const rel1 = await provider.release(lease);
  record("release", releaseSucceeded(rel1), `status=${rel1.status} msg=${rel1.message ?? "-"}`);
  await new Promise((r) => setTimeout(r, 5000));
  const rel2 = await provider.release(lease);
  record("release-idempotent", rel2.status === "not_found" || rel2.status === "released", `second release status=${rel2.status} (not_found = success)`);

  // 9. gc check: resource gone
  let gone = false;
  for (let i = 0; i < 8 && !gone; i++) {
    const m2 = await (provider as any).listManaged(DEPLOYMENT, infra.region);
    gone = !(m2 as any[]).some((r) => r.resource_id === acquiredResourceId);
    if (!gone) await new Promise((r) => setTimeout(r, 8000));
  }
  record("gc-clean", gone, `resource ${acquiredResourceId} ${gone ? "gone from listManaged" : "STILL LISTED (may be eventual-consistent or terminating)"}`);

  const failed = evidence.filter((e) => e.pass === false);
  console.log(`\nRESULT: V2 ${providerName.toUpperCase()} ${failed.length === 0 ? "PASS" : "FAIL"} (${evidence.length} steps, ${failed.length} failed)`);
}

try {
  await main();
} catch (err) {
  record("error", false, String((err as Error)?.message ?? err).slice(0, 300));
  console.log(`RESULT: V2 ${providerName.toUpperCase()} FAIL (exception)`);
} finally {
  // safety net: best-effort release so nothing keeps billing
  if (lease?.resource_id) {
    try {
      const rel = await provider.release(lease);
      record("finally-release", releaseSucceeded(rel), `safety-net release status=${rel.status}`);
    } catch (e) {
      record("finally-release", false, `safety-net release error: ${String((e as Error).message).slice(0, 200)} — TTL deadman will reclaim`);
    }
  }
  save();
  console.log(`evidence: verify-reports/v2-lifecycle-${providerName}.json`);
}
