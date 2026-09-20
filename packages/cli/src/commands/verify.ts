/**
 * `ecf verify offers|lifecycle|cleanup` — LIVE cloud verification commands
 * (docs/VERIFICATION.md V1/V2, PRD §27 release qualification).
 *
 *   verify offers    read-only market data + stock evidence (V1, zero cost)
 *   verify lifecycle end-to-end lease test on a real spot instance (V2):
 *                    write-ahead lease → acquire → idempotency (AC8) →
 *                    observe (no public IP, AC3) → renew → release →
 *                    release-again (not_found = success) → GC gone.
 *   verify cleanup   release EXPIRED managed resources of one deployment only
 *
 * Evidence is written to {verify.reportsDir}/v{1,2}-*-{provider}.json with
 * per-step timestamps. Security red line: credentials are never logged —
 * every sensitive env value is masked out of evidence files.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  ComputeLeaseSchema,
  ComputeRequirementSchema,
  EcfError,
  EcfLabel,
  LaunchSpecSchema,
  isManagedBy,
  managedLabels,
  nowIso,
  supportsGc,
} from "@ecf/contracts";
import type { Billing, ComputeLease, ComputeOffer, LaunchSpec, Provider } from "@ecf/contracts";
import { FakeProvider, InMemoryProviderRegistry, SpotpickOfferEngine } from "@ecf/spotpick";
import { createAliyunProvider } from "@ecf/provider-aliyun";
import { createTencentProvider } from "@ecf/provider-tencent";
import { addSeconds } from "@ecf/control-plane";
import type { CliConfig } from "../config.ts";
import { loadConfig } from "../config.ts";
import { hasAliyunCredentials, hasTencentCredentials } from "../compose.ts";
import { fmtNum, printTable, usageError } from "../context.ts";
import type { CommandContext } from "../context.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "offers":
      return verifyOffers(rest, ctx);
    case "lifecycle":
      return verifyLifecycle(rest, ctx);
    case "cleanup":
      return verifyCleanup(rest, ctx);
    default:
      throw usageError(`unknown verify subcommand: ${sub ?? "(missing)"} — expected: offers | lifecycle | cleanup`);
  }
}

// ---------------------------------------------------------------------------
// Provider construction (live credentials required for aliyun/tencent)
// ---------------------------------------------------------------------------

function buildVerifyProvider(
  name: string,
  opts: { deployment: string; region?: string; config: CliConfig; env: Record<string, string | undefined> },
): Provider {
  switch (name) {
    case "aliyun": {
      if (!hasAliyunCredentials(opts.env)) {
        throw new EcfError("validation", "verify aliyun requires ALIBABA_CLOUD_ACCESS_KEY_ID and ALIBABA_CLOUD_ACCESS_KEY_SECRET in the environment");
      }
      return createAliyunProvider({
        deployment: opts.deployment,
        defaultRegion: opts.region ?? opts.config.providers.aliyun?.defaultRegion ?? undefined,
        regions: opts.region ? [opts.region] : opts.config.providers.aliyun?.regions.length ? opts.config.providers.aliyun.regions : undefined,
        provisionNetwork: true, // verify runs provision vSwitch/SG as needed (requires offer zone)
        dryRun: true, // D5: DryRun before the real RunInstances
      });
    }
    case "tencent": {
      if (!hasTencentCredentials(opts.env)) {
        throw new EcfError("validation", "verify tencent requires TENCENT_CLOUD_ACCESS_KEY_ID and TENCENT_CLOUD_ACCESS_KEY_SECRET in the environment");
      }
      return createTencentProvider({
        deployment: opts.deployment,
        defaultRegion: opts.region ?? opts.config.providers.tencent?.defaultRegion ?? undefined,
      });
    }
    case "fake":
      // Deterministic in-memory stub — lets rehearsals/tests run with zero cloud calls.
      return new FakeProvider({ name: "fake" });
    default:
      throw usageError(`--provider must be aliyun, tencent (or fake for a rehearsal), got: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// Secret masking (security red line: evidence never contains credentials)
// ---------------------------------------------------------------------------

function sensitiveValues(env: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string" || v.length < 6) continue;
    if (/(KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)/i.test(k)) out.push(v);
  }
  return out;
}

function maskSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("***masked***");
  return out;
}

function writeEvidence(ctx: CommandContext, dir: string, filename: string, data: unknown): string {
  mkdirSync(dir, { recursive: true });
  const p = path.resolve(dir, filename);
  writeFileSync(p, maskSecrets(JSON.stringify(data, null, 2), sensitiveValues(ctx.env)), "utf8");
  return p;
}

// ---------------------------------------------------------------------------
// V1 — verify offers (read-only, zero cost)
// ---------------------------------------------------------------------------

async function verifyOffers(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      provider: { type: "string" },
      region: { type: "string", multiple: true },
      cpu: { type: "string", default: "2" },
      mem: { type: "string", default: "4" },
      hours: { type: "string", default: "1" },
      out: { type: "string" },
      config: { type: "string" },
    },
    allowPositionals: false,
  });
  if (!values.provider) throw usageError("verify offers requires --provider aliyun|tencent");
  const { config } = loadConfig(values.config, ctx.env);
  const provider = buildVerifyProvider(values.provider, { deployment: config.deployment, region: values.region?.[0], config, env: ctx.env });

  const registry = new InMemoryProviderRegistry();
  registry.register(provider);
  const engine = new SpotpickOfferEngine(registry);

  const hours = Number(values.hours);
  const req = ComputeRequirementSchema.parse({
    cpu: Number(values.cpu),
    memory_gib: Number(values.mem),
    regions: values.region ?? [],
    billing: ["spot", "on_demand"],
    max_seconds: Math.max(60, Math.round(hours * 3600)),
    expected_hours: hours,
    interruptible: true,
  });

  ctx.stdout(`[verify offers] collecting live market data from ${values.provider} (read-only)…`);
  const collected = await engine.collect(req);
  const estimates = await engine.rank(req);
  const top10 = estimates.slice(0, 10);
  const top3 = estimates.slice(0, 3);

  ctx.stdout(`[verify offers] stock-checking top ${top3.length}…`);
  const stockChecks: { offer_id: string; instance_type: string; region: string; zone: string; in_stock: boolean | string; checked_at: string }[] = [];
  for (const est of top3) {
    let inStock: boolean | string;
    try {
      inStock = await provider.checkStock(est.offer);
    } catch (err) {
      inStock = `error: ${err instanceof Error ? err.message : String(err)}`;
    }
    stockChecks.push({
      offer_id: est.offer.offer_id,
      instance_type: est.offer.instance_type,
      region: est.offer.region,
      zone: est.offer.zone,
      in_stock: inStock,
      checked_at: nowIso(),
    });
  }

  const evidence = {
    tool: "ecf verify offers (V1 market data — read-only, no instances created)",
    generated_at: nowIso(),
    provider: values.provider,
    requirement: req,
    provider_facts: provider.providerFacts(),
    summary: {
      total_offers: estimates.length,
      collect_warnings: collected.warnings,
      cheapest_offer_id: top10[0]?.offer.offer_id ?? null,
      cheapest_total_cny: top10[0]?.total ?? null,
      stock_checked: stockChecks.length,
    },
    ranked_offers: top10.map((e, i) => ({
      rank: i + 1,
      offer: e.offer,
      hourly: e.hourly,
      rerun_factor: e.rerun_factor,
      total: e.total,
    })),
    stock_checks: stockChecks,
    warnings: collected.warnings,
    notes: [
      "READ-ONLY verification: no instance was created.",
      "Credentials are never logged; sensitive env values are masked in this file.",
      "P6: checkStock results are point-in-time — the provider API is the final truth at launch.",
    ],
  };

  const outDir = values.out ?? config.verify.reportsDir;
  const file = writeEvidence(ctx, outDir, `v1-offers-${values.provider}.json`, evidence);

  printTable(
    ctx,
    ["#", "REGION/ZONE", "TYPE", "VCPU", "GiB", "BILLING", "PRICE/h", "TOTAL", "INTERRUPT", "STOCK"],
    top10.map((e, i) => {
      const sc = stockChecks.find((s) => s.offer_id === e.offer.offer_id);
      return [
        i + 1,
        `${e.offer.region}/${e.offer.zone || "-"}`,
        e.offer.instance_type,
        e.offer.vcpu,
        e.offer.memory_gib,
        e.offer.billing,
        `${fmtNum(e.offer.price_per_hour)} ${e.offer.currency}`,
        `${fmtNum(e.total)} CNY`,
        e.offer.interruption_rate != null ? `${fmtNum(e.offer.interruption_rate * 100, 1)}%` : "-",
        sc ? String(sc.in_stock) : "-",
      ];
    }),
  );
  for (const w of collected.warnings) ctx.stdout(`warning: [${w.provider}] ${w.message}`);
  ctx.stdout(`evidence written: ${file}`);
  return 0;
}

// ---------------------------------------------------------------------------
// V2 — verify lifecycle (real spot instance, step-by-step evidence)
// ---------------------------------------------------------------------------

interface VerifyStep {
  step: string;
  at: string;
  request?: unknown;
  result?: unknown;
  pass: boolean;
  detail: string;
}

async function verifyLifecycle(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      provider: { type: "string" },
      region: { type: "string" },
      "instance-type": { type: "string" },
      "image-id": { type: "string" },
      "ttl-minutes": { type: "string" },
      billing: { type: "string", default: "spot" },
      cpu: { type: "string", default: "2" },
      mem: { type: "string", default: "2" },
      "disk-gib": { type: "string", default: "20" },
      "observe-timeout-seconds": { type: "string", default: "300" },
      out: { type: "string" },
      yes: { type: "boolean", default: false },
      config: { type: "string" },
    },
    allowPositionals: false,
  });
  if (!values.provider) throw usageError("verify lifecycle requires --provider aliyun|tencent");
  const providerName = values.provider;
  if (providerName !== "aliyun" && providerName !== "tencent" && providerName !== "fake") {
    throw usageError(`--provider must be aliyun|tencent|fake, got: ${providerName}`);
  }
  const billing = values.billing as Billing;
  if (billing !== "spot" && billing !== "on_demand") throw usageError(`--billing must be spot|on_demand, got: ${values.billing}`);

  const { config } = loadConfig(values.config, ctx.env);
  const ttlMinutes = values["ttl-minutes"] !== undefined ? Number(values["ttl-minutes"]) : config.verify.ttlMinutes;
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1) throw usageError(`--ttl-minutes must be a positive integer, got: ${values["ttl-minutes"]}`);
  // Cost guard (§27 resource-leak red line): hard cap the exposure window.
  if (ttlMinutes > 60) {
    throw new EcfError("validation", `cost guard: --ttl-minutes ${ttlMinutes} > 60 refused (provider TTL is the deadman backstop; keep verification cheap)`);
  }

  const verifyDeployment = `${config.deployment}-verify`;
  const provider = buildVerifyProvider(providerName, {
    deployment: verifyDeployment,
    region: values.region ?? config.verify.region ?? undefined,
    config,
    env: ctx.env,
  });
  const region = values.region ?? config.verify.region ?? provider.defaultRegions()[0];
  if (!region) throw new EcfError("validation", "no region resolved: pass --region or set verify.region");

  const registry = new InMemoryProviderRegistry();
  registry.register(provider);
  const engine = new SpotpickOfferEngine(registry);

  const steps: VerifyStep[] = [];
  const startedMs = Date.now();
  let failed = false;
  let acquiredResourceId: string | null = null;
  let released = false;
  let lease: ComputeLease | null = null;
  let chosenOffer: ComputeOffer | null = null;
  let imageId: string | null = null;

  const record = async (
    name: string,
    fn: () => Promise<{ pass: boolean; detail?: string; request?: unknown; result?: unknown }>,
  ): Promise<boolean> => {
    const at = nowIso();
    try {
      const r = await fn();
      steps.push({ step: name, at, request: r.request ?? null, result: r.result ?? null, pass: r.pass, detail: r.detail ?? "" });
      ctx.stdout(`[${r.pass ? "PASS" : "FAIL"}] ${name}${r.detail ? ` — ${r.detail}` : ""}`);
      if (!r.pass) failed = true;
      return r.pass;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      steps.push({ step: name, at, pass: false, detail });
      ctx.stdout(`[FAIL] ${name} — ${detail}`);
      failed = true;
      return false;
    }
  };

  const finish = async (): Promise<number> => {
    // Best-effort release so a mid-run failure never leaks a billed instance.
    if (acquiredResourceId !== null && !released && lease) {
      await record("cleanup_release (best-effort after failure)", async () => {
        const res = await provider.release(lease as ComputeLease);
        return { pass: res.status === "released" || res.status === "not_found", detail: `release → ${res.status}`, result: res };
      });
    }
    const passed = steps.filter((s) => s.pass).length;
    const summary = {
      pass: !failed,
      steps_total: steps.length,
      steps_passed: passed,
      steps_failed: steps.length - passed,
      duration_seconds: Math.round((Date.now() - startedMs) / 1000),
    };
    const evidence = {
      tool: "ecf verify lifecycle (V2 lease lifecycle — real provider calls)",
      generated_at: nowIso(),
      provider: providerName,
      region,
      deployment: verifyDeployment,
      config_summary: {
        billing,
        ttl_minutes: ttlMinutes,
        cpu: Number(values.cpu),
        memory_gib: Number(values.mem),
        system_disk_gib: Number(values["disk-gib"]),
        instance_type_requested: values["instance-type"] ?? null,
        image_id: imageId,
        offer: chosenOffer
          ? {
              offer_id: chosenOffer.offer_id,
              instance_type: chosenOffer.instance_type,
              region: chosenOffer.region,
              zone: chosenOffer.zone,
              billing: chosenOffer.billing,
              price_per_hour: chosenOffer.price_per_hour,
              currency: chosenOffer.currency,
            }
          : null,
      },
      lease: lease
        ? {
            lease_id: lease.lease_id,
            epoch: lease.epoch,
            enforcement: lease.enforcement,
            resource_id: lease.resource_id ?? acquiredResourceId,
            expires_at: lease.expires_at,
            idempotency_key: lease.idempotency_key,
          }
        : null,
      steps,
      summary,
      notes: [
        "AC5 deviation (flagged): production launches use the PINNED NodeImageRevision from the control-plane registry; this lifecycle verification uses a public image supplied via --image-id / verify.imageId.",
        providerName === "tencent"
          ? "Documented deviation (§17.4): Tencent CVM has no AutoReleaseTime — renew returns 'unsupported'; the deadman switch degrades to local_reaper + sweeper."
          : "Renew extends the provider-side deadman switch (Aliyun AutoReleaseTime, §17.4).",
        "Credentials are never logged; sensitive env values are masked in this file.",
      ],
    };
    const outDir = values.out ?? config.verify.reportsDir;
    const file = writeEvidence(ctx, outDir, `v2-lifecycle-${providerName}.json`, evidence);
    ctx.stdout("");
    ctx.stdout(`═══ verify lifecycle (${providerName}): ${summary.pass ? "PASS" : "FAIL"} — ${passed}/${steps.length} steps in ${summary.duration_seconds}s ═══`);
    ctx.stdout(`evidence written: ${file}`);
    return summary.pass ? 0 : 1;
  };

  try {
    // (1) pick offer — cheapest satisfying cpu/mem in region; spot preferred; stock-checked.
    const picked = await pickOffer(engine, provider, {
      cpu: Number(values.cpu),
      mem: Number(values.mem),
      region,
      billing,
      instanceType: values["instance-type"] ?? config.verify.instanceType ?? undefined,
    });
    if (!picked) {
      await record("pick_offer", async () => ({
        pass: false,
        detail: `no in-stock ${billing} offer satisfies cpu=${values.cpu} mem=${values.mem} in ${region} (instance-type filter: ${values["instance-type"] ?? "none"})`,
      }));
      return await finish();
    }
    chosenOffer = picked.offer;
    await record("pick_offer", async () => ({
      pass: true,
      detail: `${picked.offer.instance_type} ${picked.offer.billing} ${fmtNum(picked.offer.price_per_hour)}${picked.offer.currency}/h in ${picked.offer.region}/${picked.offer.zone} (stock: ${String(picked.inStock)})`,
      request: { cpu: values.cpu, mem: values.mem, region, billing, instance_type: values["instance-type"] ?? null },
      result: { offer_id: picked.offer.offer_id, rank: picked.rank, candidates_ranked: picked.total },
    }));

    // Cost guard: print the estimate and require explicit --yes.
    const estCost = picked.offer.price_per_hour * (ttlMinutes / 60);
    ctx.stdout(`estimated cost: ~${fmtNum(estCost)} ${picked.offer.currency} for ${ttlMinutes} min of ${picked.offer.instance_type} (${picked.offer.billing}) + minimal disk`);
    if (!values.yes) {
      ctx.stderr("refusing to acquire without confirmation — re-run with --yes (non-interactive runs pass --yes)");
      return 2;
    }

    // (2) resolve image — flag > config; no public-image lookup is exported by provider ops in the MVP.
    imageId = values["image-id"] ?? config.verify.imageId ?? null;
    const imageOk = await record("resolve_image", async () =>
      imageId
        ? { pass: true, detail: `image_id=${imageId} (public image — production uses the pinned NodeImageRevision, AC5)`, result: { image_id: imageId, source: values["image-id"] ? "--image-id flag" : "config verify.imageId" } }
        : {
            pass: false,
            detail:
              "no image id: pass --image-id or set verify.imageId in ecf.config.json " +
              "(the MVP provider ops do not export a public-image lookup; production launches resolve the pinned NodeImageRevision per AC5)",
          },
    );
    if (!imageOk || !imageId) return await finish();

    // (3) write-ahead lease (§17.1) — constructed locally, control-plane-free.
    const now = nowIso();
    const leaseId = `verify-${Date.now()}`;
    const expiresAt = addSeconds(now, ttlMinutes * 60);
    lease = ComputeLeaseSchema.parse({
      lease_id: leaseId,
      tenant: "verify",
      epoch: 1,
      provider: providerName,
      account: "",
      resource_class: "elastic",
      region,
      zone: chosenOffer.zone === "" ? null : chosenOffer.zone,
      isolation: "vm",
      // §17.4: Aliyun has a provider-side deadman; Tencent degrades to local reaper/sweeper.
      enforcement: providerName === "aliyun" ? "provider_ttl" : "local_reaper",
      billing: chosenOffer.billing,
      expires_at: expiresAt,
      interruptible: chosenOffer.billing === "spot",
      idempotency_key: leaseId,
      node_image: { revision_id: "verify-public-image", provider_image_id: imageId },
      offer: chosenOffer,
      state: "Acquiring", // write-ahead: the lease exists BEFORE the provider call
      created_at: now,
      updated_at: now,
    });
    const launch: LaunchSpec = LaunchSpecSchema.parse({
      region,
      zone: chosenOffer.zone === "" ? null : chosenOffer.zone,
      instance_type: values["instance-type"] ?? chosenOffer.instance_type,
      billing: chosenOffer.billing,
      arch: chosenOffer.arch,
      isolation: "vm",
      node_image: { revision_id: "verify-public-image", provider_image_id: imageId },
      system_disk_gib: Number(values["disk-gib"]),
      network: { public_ip: false, egress_class: "registries" }, // AC3: private worker
      ttl_minutes: ttlMinutes,
      labels: managedLabels({ deployment: verifyDeployment, leaseId, tenant: "verify", purpose: "verify", expiresAt }),
      purpose: "verify",
    });
    const leaseLocal: ComputeLease = lease;
    await record("write_ahead_lease", async () => ({
      pass: true,
      detail: `lease ${leaseId} epoch 1 enforcement=${leaseLocal.enforcement} expires_at=${expiresAt}`,
      request: { lease_id: leaseId, ttl_minutes: ttlMinutes, labels: launch.labels },
      result: { state: leaseLocal.state, idempotency_key: leaseLocal.idempotency_key },
    }));

    // (4) acquire
    const acquireOk = await record("acquire", async () => {
      const res = await provider.acquire(lease as ComputeLease, launch);
      const pass = (res.status === "acquired" || res.status === "already_exists") && Boolean(res.resource_id);
      if (pass && res.resource_id) acquiredResourceId = res.resource_id;
      return {
        pass,
        detail: `status=${res.status} resource_id=${res.resource_id ?? "-"} private_ip=${res.private_ip ?? "-"} public_ip=${res.public_ip ?? "none"}`,
        request: { instance_type: launch.instance_type, billing: launch.billing, ttl_minutes: ttlMinutes, client_token: "deterministic f(lease_id, epoch) — §17.1" },
        result: res,
      };
    });
    if (!acquireOk || !lease) return await finish();
    lease = { ...lease, resource_id: acquiredResourceId };

    // (5) idempotency (AC8): same lease+epoch → no second instance.
    await record("acquire_idempotent (AC8)", async () => {
      const res = await provider.acquire(lease as ComputeLease, launch);
      const sameResource = res.resource_id === acquiredResourceId;
      let managedCount: number | null = null;
      if (providerName === "aliyun" && supportsGc(provider)) {
        const managed = await provider.listManaged(verifyDeployment, region);
        managedCount = managed.filter((m) => m.labels[EcfLabel.lease] === leaseId).length;
      }
      const pass = (res.status === "already_exists" || (res.status === "acquired" && sameResource)) && (managedCount === null || managedCount === 1);
      return {
        pass,
        detail: `second acquire → ${res.status}, same resource: ${String(sameResource)}${managedCount !== null ? `, managed instances for lease: ${managedCount}` : ""}`,
        request: { lease_id: leaseId, epoch: 1, note: "identical repeat of step acquire" },
        result: { ...res, managed_count_for_lease: managedCount },
      };
    });

    // (6) observe until running; assert NO public IP (AC3).
    await record("observe_running (AC3 private)", async () => {
      const timeoutMs = Number(values["observe-timeout-seconds"]) * 1000;
      const deadline = Date.now() + timeoutMs;
      let attempt = 0;
      for (;;) {
        attempt += 1;
        const obs = await provider.observe(lease as ComputeLease);
        if (obs.status === "running") {
          const noPublic = obs.public_ip === null || obs.public_ip === undefined || obs.public_ip === "";
          return {
            pass: noPublic,
            detail: noPublic
              ? `running after ${attempt} poll(s) (~${Math.round((Date.now() - (deadline - timeoutMs)) / 1000)}s), private_ip=${obs.private_ip ?? "-"}, public_ip=none`
              : `AC3 VIOLATION: observe returned public_ip=${String(obs.public_ip)}`,
            request: { poll_interval_seconds: 5, timeout_seconds: timeoutMs / 1000 },
            result: obs,
          };
        }
        if (obs.status === "not_found" || obs.status === "interrupted") {
          return { pass: false, detail: `observe → ${obs.status}: ${obs.message ?? ""}`, result: obs };
        }
        if (Date.now() >= deadline) {
          return { pass: false, detail: `timeout after ${attempt} polls (${timeoutMs / 1000}s), last status=${obs.status}`, result: obs };
        }
        await sleep(5000);
      }
    });

    // (7) renew — aliyun extends the deadman; tencent documents "unsupported".
    await record("renew", async () => {
      const newExpiry = addSeconds(lease?.expires_at ?? nowIso(), 30 * 60);
      const res = await provider.renew(lease as ComputeLease, newExpiry);
      if (providerName === "tencent") {
        return {
          pass: res.status === "unsupported",
          detail: `status=${res.status} (expected 'unsupported' — CVM has no AutoReleaseTime; sweeper+local reaper backstop, documented deviation)`,
          request: { expires_at: newExpiry },
          result: res,
        };
      }
      if (res.status === "renewed" && lease) lease = { ...lease, expires_at: res.expires_at ?? newExpiry };
      return {
        pass: res.status === "renewed",
        detail: `status=${res.status} expires_at=${res.expires_at ?? "-"}`,
        request: { expires_at: newExpiry },
        result: res,
      };
    });

    // (8) release
    const releaseOk = await record("release", async () => {
      const res = await provider.release(lease as ComputeLease);
      if (res.status === "released" || res.status === "not_found") released = true;
      return { pass: res.status === "released", detail: `status=${res.status}`, result: res };
    });

    // (9) release again → not_found counts as success (§17.6, AC8).
    if (releaseOk) {
      await record("release_again (§17.6 idempotent)", async () => {
        const res = await provider.release(lease as ComputeLease);
        return { pass: res.status === "not_found", detail: `status=${res.status} (expected not_found)`, result: res };
      });
    }

    // (10) GC view: our resource must be gone from listManaged.
    await record("gc_resource_gone", async () => {
      if (!supportsGc(provider)) return { pass: true, detail: "provider has no GC support — skipped" };
      const managed = await provider.listManaged(verifyDeployment);
      const stillThere = managed.filter((m) => m.resource_id === acquiredResourceId);
      return {
        pass: stillThere.length === 0,
        detail: stillThere.length === 0 ? `listManaged(${verifyDeployment}) shows ${managed.length} resource(s), ours is gone` : `STILL PRESENT: ${stillThere.map((m) => m.resource_id).join(", ")}`,
        result: { managed_count: managed.length, ours_present: stillThere.length > 0 },
      };
    });

    return await finish();
  } catch (err) {
    ctx.stderr(`[verify lifecycle] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    failed = true;
    return await finish();
  }
}

async function pickOffer(
  engine: SpotpickOfferEngine,
  provider: Provider,
  opts: { cpu: number; mem: number; region: string; billing: Billing; instanceType?: string },
): Promise<{ offer: ComputeOffer; inStock: boolean; rank: number; total: number } | null> {
  const req = ComputeRequirementSchema.parse({
    cpu: opts.cpu,
    memory_gib: opts.mem,
    regions: [opts.region],
    // Spot preferred; on-demand allowed as a recorded fallback when billing=spot finds nothing.
    billing: opts.billing === "spot" ? ["spot", "on_demand"] : ["on_demand"],
    max_seconds: 3600,
    interruptible: true,
  });
  const estimates = await engine.rank(req);
  const candidates = estimates.filter((e) => (opts.instanceType ? e.offer.instance_type === opts.instanceType : true));
  // Spot first (preference), then whatever else ranked.
  candidates.sort((a, b) => Number(b.offer.billing === opts.billing) - Number(a.offer.billing === opts.billing));
  for (const [i, est] of candidates.slice(0, 10).entries()) {
    try {
      if (await provider.checkStock(est.offer)) {
        return { offer: est.offer, inStock: true, rank: i + 1, total: candidates.length };
      }
    } catch {
      // stock check failed → try the next candidate (P6 degradation)
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// verify cleanup — deployment-scoped GC of EXPIRED managed resources only
// ---------------------------------------------------------------------------

async function verifyCleanup(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      provider: { type: "string" },
      deployment: { type: "string" },
      region: { type: "string" },
      out: { type: "string" },
      config: { type: "string" },
    },
    allowPositionals: false,
  });
  if (!values.provider) throw usageError("verify cleanup requires --provider aliyun|tencent");
  const { config } = loadConfig(values.config, ctx.env);
  const deployment = values.deployment ?? config.deployment;
  const provider = buildVerifyProvider(values.provider, { deployment, region: values.region, config, env: ctx.env });
  if (!supportsGc(provider)) throw new EcfError("validation", `provider ${values.provider} does not support GC listing`);

  ctx.stdout(`[verify cleanup] listing managed resources for deployment '${deployment}' (never touches other deployments)…`);
  const managed = await provider.listManaged(deployment, values.region);
  const nowMs = Date.now();
  const report: { resource_id: string; region: string; state: string | null; expires_at_hint: string | null; action: string; detail?: string }[] = [];

  for (const m of managed) {
    // Defense in depth (§17.6): re-verify ownership labels before any delete.
    if (!isManagedBy(m.labels, deployment)) {
      report.push({ resource_id: m.resource_id, region: m.region, state: m.state ?? null, expires_at_hint: m.expires_at_hint ?? null, action: "skipped", detail: "labels do not match deployment (ownership guard)" });
      continue;
    }
    const expiry = m.expires_at_hint ? Date.parse(m.expires_at_hint) : Number.NaN;
    if (!Number.isFinite(expiry) || expiry >= nowMs) {
      report.push({ resource_id: m.resource_id, region: m.region, state: m.state ?? null, expires_at_hint: m.expires_at_hint ?? null, action: "kept", detail: Number.isFinite(expiry) ? "not expired" : "no expiry hint" });
      continue;
    }
    const leaseStub = ComputeLeaseSchema.parse({
      lease_id: m.labels[EcfLabel.lease] ?? `cleanup-${m.resource_id}`,
      tenant: m.labels[EcfLabel.tenant] ?? "default",
      epoch: 1,
      provider: provider.name,
      resource_class: "elastic",
      resource_id: m.resource_id,
      region: m.region,
      isolation: "vm",
      enforcement: provider.name === "aliyun" ? "provider_ttl" : "local_reaper",
      billing: "spot",
      expires_at: m.expires_at_hint ?? nowIso(),
      idempotency_key: `cleanup:${m.resource_id}`,
      state: "Releasing",
      created_at: m.created_at ?? nowIso(),
      updated_at: nowIso(),
    });
    try {
      const res = await provider.release(leaseStub);
      report.push({ resource_id: m.resource_id, region: m.region, state: m.state ?? null, expires_at_hint: m.expires_at_hint ?? null, action: `release → ${res.status}`, detail: res.message ?? undefined });
    } catch (err) {
      report.push({ resource_id: m.resource_id, region: m.region, state: m.state ?? null, expires_at_hint: m.expires_at_hint ?? null, action: "release FAILED", detail: err instanceof Error ? err.message : String(err) });
    }
  }

  printTable(
    ctx,
    ["RESOURCE_ID", "REGION", "STATE", "EXPIRES_AT", "ACTION", "DETAIL"],
    report.map((r) => [r.resource_id, r.region, r.state, r.expires_at_hint, r.action, r.detail ?? ""]),
  );
  const releasedCount = report.filter((r) => r.action.startsWith("release → released") || r.action.startsWith("release → not_found")).length;
  const failedCount = report.filter((r) => r.action === "release FAILED").length;
  ctx.stdout(`cleanup summary: ${managed.length} managed, ${releasedCount} released, ${report.filter((r) => r.action === "kept").length} kept, ${report.filter((r) => r.action === "skipped").length} skipped, ${failedCount} failed`);

  const outDir = values.out ?? config.verify.reportsDir;
  const file = writeEvidence(ctx, outDir, `cleanup-${values.provider}-${Date.now()}.json`, {
    tool: "ecf verify cleanup",
    generated_at: nowIso(),
    provider: values.provider,
    deployment,
    region: values.region ?? null,
    managed_found: managed.length,
    report,
  });
  ctx.stdout(`report written: ${file}`);
  return failedCount > 0 ? 1 : 0;
}
