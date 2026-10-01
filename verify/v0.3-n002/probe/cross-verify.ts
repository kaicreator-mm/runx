/**
 * cross-verify.ts — N002 F3 probe cross-verification (host-side, disposable).
 *
 * Re-checks the LIVE evidence captured during the probe run through the REAL
 * @ecf/network verifiers — not the enforcer's bash mirrors:
 *   1. verifyLiveRuleset: the live ruleset JSON captured inside the job
 *      namespace right after install must EXACTLY equal the compiled ordered
 *      readback spec (comment, verdict and every matched address/port, in
 *      order) — for the standard gate AND the hostile-topology gate.
 *   2. parseGateCounters + decideBudgetAction: the post-threshold live JSON
 *      must show external bytes >= budget, exactly one budget-deny rule for
 *      deny, and a real kernel throttle rule (limit rate) for throttle.
 *   3. evaluateAdmission: for every decisive admission case, the TS verdict
 *      must equal the enforcer's logged decision (fail-closed parity),
 *      including policy/enforcer currentness; plus a pure-TS negative proving
 *      a READY binding with a mismatched policy revision is refused.
 *   4. installPrecondition: the p-cost policy must be refused by the TS
 *      installer precondition, matching the enforcer's ledgered refusal.
 *   5. compiler determinism: recompiling must reproduce the exact ruleset
 *      bytes and policy revision recorded in the run.
 *   6. failure ledgers: the run must contain the meter-failure and
 *      action-install-failure fail-close events and the watchdog timing
 *      bound (staleness + heartbeat interval <= 3000ms).
 *
 * usage: tsx cross-verify.ts <distDir> <evidenceDir>
 * exit 0 = all cross-checks agree.
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { NetworkSpecSchema, compileEgressPolicy } from "../../../packages/contracts/src/index.ts";
import {
  NFT_COMMENT,
  NetworkEnforcementBindingSchema,
  compileJobGate,
  decideBudgetAction,
  evaluateAdmission,
  installPrecondition,
  parseGateCounters,
  verifyLiveRuleset,
  type JobGateTopology,
} from "../../../packages/network/src/index.ts";

const dist = process.argv[2] ?? "../dist";
const evDir = process.argv[3] ?? "../evidence";
const raw = join(evDir, "raw");
const problems: string[] = [];
function requireFile(p: string): string {
  if (!existsSync(p)) {
    problems.push(`missing evidence file: ${p}`);
    return "{}";
  }
  const content = readFileSync(p, "utf8");
  if (content.trim() === "") {
    problems.push(`empty evidence file: ${p}`);
    return "{}";
  }
  return content;
}
function gateOf(job: string): Record<string, unknown> {
  return JSON.parse(requireFile(join(dist, job, "gate.json")));
}
function topologyOf(g: Record<string, unknown>): JobGateTopology {
  // the gate.json carries the exact compile topology (incl. per-scenario
  // hostile overrides) — no hardcoding.
  const t = g.topology as {
    seq: number;
    resolverIps: string[];
    proxyEndpoints: Array<{ ip: string; port: number }>;
    internalCidrs: string[];
    metadataEndpoints?: string[];
  } | undefined;
  if (!t) {
    problems.push("gate.json missing topology block");
    return JobGateTopologyFallback(g);
  }
  return {
    seq: t.seq,
    resolverIps: t.resolverIps,
    proxyEndpoints: t.proxyEndpoints,
    internalCidrs: t.internalCidrs,
    metadataEndpoints: t.metadataEndpoints ?? [],
  };
}
function JobGateTopologyFallback(g: Record<string, unknown>): JobGateTopology {
  return {
    seq: g.scenario ? (g.scenario as { seq: number }).seq : 1,
    resolverIps: [(g.addr as { resolver: string }).resolver],
    proxyEndpoints:
      (g.addr as { useSquid?: boolean }).useSquid
        ? [{ ip: (g.addr as { proxyIp: string }).proxyIp, port: (g.addr as { proxyPort: number }).proxyPort }]
        : [],
    internalCidrs: ["172.28.0.0/24"],
    metadataEndpoints: [],
  };
}
const ENFORCER = { enforcerId: "ecf-enf-probe-w1", enforcerRevision: "n002-f3-probe-2", heartbeatTimeoutMs: 3000 };
// fresh live currentness evidence shape the TS admission now REQUIRES
// (P1-R2-1): the parity cases below mirror the enforcer's actual boundary
// state — refusals short-circuit before the live check (live OK is the
// neutral witness), and the ADMIT case passed a real readback + heartbeat.
const LIVE_OK = { rulesetVerified: true, heartbeatAgeMs: 120, heartbeatBudgetMs: 3000 };

// 1) live ruleset EXACT readback (post-install snapshots) -----------------------
{
  const jobs = ["p-allow", "p-hostile"];
  for (const job of jobs) {
    const g = gateOf(job);
    const liveFile = job === "p-allow" ? "live-p-allow-after-install.json" : "live-p-hostile-after-install.json";
    const live = JSON.parse(requireFile(join(raw, liveFile)));
    const spec = NetworkSpecSchema.parse(g.spec);
    const policy = compileEgressPolicy(spec);
    const recompiled = compileJobGate(
      {
        identity: g.binding as never,
        spec,
        policy,
        topology: topologyOf(g),
        enforcer: ENFORCER,
      },
      (g.binding as { boundAt: string }).boundAt,
    );
    const v = verifyLiveRuleset(
      { policyRevision: recompiled.policyRevision, readbackRules: recompiled.readbackRules },
      live,
    );
    if (!v.ok) problems.push(`verifyLiveRuleset(${job} post-install): ${v.mismatches.join("; ")}`);
    if (recompiled.policyRevision !== (g.policyRevision as string)) {
      problems.push(`${job}: recompiled revision differs from gate.json`);
    }
  }
}

// 2) counters + budget decision on the post-threshold snapshots ----------------
{
  const g = gateOf("p-allow");
  const live = JSON.parse(requireFile(join(raw, "live-p-allow-after-budget.json")));
  const counters = parseGateCounters(live);
  const budget = g.budget as { maxExternalBytes: number | null; action: "deny" | "throttle" | "terminate"; actionId: string };
  const decision = decideBudgetAction(
    { maxExternalBytes: budget.maxExternalBytes, action: budget.action, actionId: budget.actionId },
    counters.externalBytes,
  );
  if (decision.action !== "deny" || decision.actionId !== budget.actionId) {
    problems.push(`decideBudgetAction mismatch: ${JSON.stringify(decision)}`);
  }
  const denyRules = (live.nftables as Array<{ rule?: { comment?: string; chain?: string } }>).filter(
    (i) => (i.rule?.comment ?? "").startsWith(NFT_COMMENT.budgetDeny),
  );
  if (denyRules.length !== 2) problems.push(`expected exactly 2 live budget-deny rules (output+input), got ${denyRules.length}`);
  if (!denyRules.some((r) => r.rule?.chain === "output") || !denyRules.some((r) => r.rule?.chain === "input")) {
    problems.push("budget-deny rules missing a direction (must gate output AND input)");
  }

  // throttle scenario: the live ruleset must carry a REAL kernel rate limit
  // (a `limit` statement on the inserted throttle rule), never a plain deny.
  const gt = gateOf("p-throttle");
  const liveT = JSON.parse(requireFile(join(raw, "live-p-throttle-after-budget.json")));
  const countersT = parseGateCounters(liveT);
  const budgetT = gt.budget as { maxExternalBytes: number | null; action: "deny" | "throttle" | "terminate"; actionId: string; throttleRateKbytes: number | null };
  const decisionT = decideBudgetAction(
    { maxExternalBytes: budgetT.maxExternalBytes, action: budgetT.action, actionId: budgetT.actionId },
    countersT.externalBytes,
  );
  if (decisionT.action !== "throttle") problems.push(`throttle decision mismatch: ${JSON.stringify(decisionT)}`);
  const throttleRules = (liveT.nftables as Array<{ rule?: { comment?: string; chain?: string; expr?: unknown } }>).filter(
    (i) => (i.rule?.comment ?? "").startsWith(NFT_COMMENT.budgetThrottle),
  );
  if (throttleRules.length !== 2) problems.push(`expected exactly 2 live throttle rules (output+input), got ${throttleRules.length}`);
  if (!throttleRules.some((r) => r.rule?.chain === "output") || !throttleRules.some((r) => r.rule?.chain === "input")) {
    problems.push("throttle rules missing a direction (must gate output AND input)");
  }
  const throttleHasLimit = throttleRules.every((r) =>
    JSON.stringify(r.rule?.expr ?? []).includes('"limit"'),
  );
  if (!throttleHasLimit) problems.push("live throttle rule has no kernel limit statement (deny masquerading as throttle?)");
}

// 3) admission parity: TS evaluateAdmission vs the enforcer's logged decisions
{
  const logged = requireFile(join(evDir, "admissions.jsonl"))
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { job: string; reason: string });
  const byJob = new Map<string, string>();
  for (const rec of logged) if (!byJob.has(rec.job)) byJob.set(rec.job, rec.reason); // first decision per job
  const expects: Array<{ job: string; bindingFile: string | null }> = [
    { job: "p-cost", bindingFile: null },
    { job: "p-nobinding", bindingFile: null },
    { job: "p-stale", bindingFile: join(raw, "binding-p-stale-final.json") },
    { job: "p-fc", bindingFile: join(raw, "binding-p-fc-final.json") },
    { job: "p-tamper", bindingFile: join(raw, "binding-p-tamper-final.json") },
    { job: "p-allow", bindingFile: join(raw, "binding-p-allow-at-admit.json") },
  ];
  for (const { job, bindingFile } of expects) {
    const g = gateOf(job);
    const spec = g.spec as { max_external_cost?: number | null };
    let binding = null;
    if (bindingFile !== null && existsSync(bindingFile)) {
      binding = NetworkEnforcementBindingSchema.parse(JSON.parse(readFileSync(bindingFile, "utf8")));
    }
    const decision = evaluateAdmission({
      requested: {
        egressClass: (g.scenario as { egressClass: string }).egressClass,
        maxExternalBytes: (g.budget as { maxExternalBytes: number | null }).maxExternalBytes,
        maxExternalCost: spec.max_external_cost ?? null,
      },
      identity: {
        jobId: (g.binding as { jobId: string }).jobId,
        leaseId: (g.binding as { leaseId: string }).leaseId,
        epoch: (g.binding as { epoch: number }).epoch,
      },
      expected: {
        policyRevision: g.policyRevision as string,
        enforcerId: (g.binding as { enforcerId: string }).enforcerId,
        enforcerRevision: (g.binding as { enforcerRevision: string }).enforcerRevision,
      },
      binding,
      live: LIVE_OK,
      hardCostCapability: { registered: false, capabilityId: null },
    });
    const loggedReason = byJob.get(job);
    if (loggedReason !== decision.reason) {
      problems.push(`admission parity ${job}: enforcer=${loggedReason} ts=${decision.reason}`);
    }
  }

  // pure-TS currentness negatives: a READY binding with fresh live evidence
  // that FAILS at the admission boundary must be refused before Runtime
  // READY (P1-R2-1) — the persisted binding alone is never sufficient.
  {
    const g = gateOf("p-allow");
    const ready = NetworkEnforcementBindingSchema.parse({
      ...(g.binding as Record<string, unknown>),
      status: "ready",
    });
    const base = {
      requested: { egressClass: "allowlist", maxExternalBytes: null, maxExternalCost: null },
      identity: { jobId: ready.jobId, leaseId: ready.leaseId, epoch: ready.epoch },
      expected: {
        policyRevision: ready.policyRevision,
        enforcerId: ready.enforcerId,
        enforcerRevision: ready.enforcerRevision,
      },
      binding: ready,
      hardCostCapability: { registered: false, capabilityId: null },
    };
    const dLive = evaluateAdmission({ ...base, live: { ...LIVE_OK, rulesetVerified: false } });
    if (dLive.reason !== "REFUSED_LIVE_RULESET_MISMATCH") {
      problems.push(`live-readback negative: expected REFUSED_LIVE_RULESET_MISMATCH, got ${dLive.reason}`);
    }
    const dHb = evaluateAdmission({ ...base, live: { ...LIVE_OK, heartbeatAgeMs: "STALE" } });
    if (dHb.reason !== "REFUSED_ENFORCER_NOT_CURRENT") {
      problems.push(`heartbeat negative: expected REFUSED_ENFORCER_NOT_CURRENT, got ${dHb.reason}`);
    }
  }

  // pure-TS currentness negative: a READY binding carrying a foreign policy
  // revision MUST be refused before Runtime READY (P1-2).
  {
    const g = gateOf("p-allow");
    const ready = NetworkEnforcementBindingSchema.parse({
      ...(g.binding as Record<string, unknown>),
      status: "ready",
    });
    const d = evaluateAdmission({
      requested: { egressClass: "allowlist", maxExternalBytes: null, maxExternalCost: null },
      identity: { jobId: ready.jobId, leaseId: ready.leaseId, epoch: ready.epoch },
      expected: {
        policyRevision: `${ready.policyRevision.slice(0, 63)}0`,
        enforcerId: ready.enforcerId,
        enforcerRevision: ready.enforcerRevision,
      },
      binding: ready,
      hardCostCapability: { registered: false, capabilityId: null },
    });
    if (d.reason !== "REFUSED_POLICY_REVISION_MISMATCH") {
      problems.push(`revision-mismatch negative: expected REFUSED_POLICY_REVISION_MISMATCH, got ${d.reason}`);
    }
  }
}

// 4) installer precondition parity (P1-5) ---------------------------------------
{
  const g = gateOf("p-cost");
  const p = installPrecondition(
    { max_external_cost: (g.compiledPolicy as { max_external_cost: number | null }).max_external_cost },
    { registered: false, capabilityId: null },
  );
  if (p.ok || p.reason !== "REFUSED_UNSUPPORTED_HARD_COST") {
    problems.push(`installPrecondition(p-cost): ${JSON.stringify(p)}`);
  }
  const refusals = requireFile(join(raw, "install-refusals.jsonl"))
    .split("\n")
    .filter((l) => l.includes('"p-cost"'));
  if (refusals.length !== 1) {
    problems.push(`expected 1 ledgered p-cost installer refusal, got ${refusals.length}`);
  }
}

// 5) compiler determinism end-to-end -------------------------------------------
{
  for (const job of ["p-allow", "p-none", "p-term", "p-stale", "p-reg", "p-internal", "p-internet", "p-throttle", "p-hostile", "p-tamper", "p-hook", "p-burst", "p-multiproxy", "p-multiproxy2"]) {
    const g = gateOf(job);
    const spec = NetworkSpecSchema.parse(g.spec);
    const policy = compileEgressPolicy(spec);
    const recompiled = compileJobGate(
      {
        identity: g.binding as never,
        spec,
        policy,
        topology: topologyOf(g),
        enforcer: ENFORCER,
      },
      (g.binding as { boundAt: string }).boundAt,
    );
    const distRuleset = readFileSync(join(dist, job, "gate.nft"), "utf8");
    if (recompiled.ruleset !== distRuleset) problems.push(`determinism: recompiled ruleset differs for ${job}`);
    if (recompiled.policyRevision !== g.policyRevision) problems.push(`determinism: revision differs for ${job}`);
  }
}

// 5b) P1-R2-1/R2-3 live-mutation negatives through the REAL TS verifier --------
{
  // re-hooked chain: same rules/policies at hook forward must fail (and the
  // failure must name the attachment, not merely a rule diff)
  {
    const g = gateOf("p-hook");
    const spec = NetworkSpecSchema.parse(g.spec);
    const policy = compileEgressPolicy(spec);
    const recompiled = compileJobGate(
      { identity: g.binding as never, spec, policy, topology: topologyOf(g), enforcer: ENFORCER },
      (g.binding as { boundAt: string }).boundAt,
    );
    const live = JSON.parse(requireFile(join(raw, "live-p-hook-rehooked.json")));
    const v = verifyLiveRuleset(
      { policyRevision: recompiled.policyRevision, readbackRules: recompiled.readbackRules },
      live,
    );
    if (v.ok || !v.mismatches.some((m) => m.includes("hook forward") || m.includes("hook"))) {
      problems.push(`rehooked negative: expected a hook-attachment mismatch, got ok=${v.ok} [${v.mismatches.join("; ")}]`);
    }
  }
  // widened burst: same rate/comment, wider bucket must fail on the burst token
  {
    const g = gateOf("p-burst");
    const spec = NetworkSpecSchema.parse(g.spec);
    const policy = compileEgressPolicy(spec);
    const recompiled = compileJobGate(
      { identity: g.binding as never, spec, policy, topology: topologyOf(g), enforcer: ENFORCER },
      (g.binding as { boundAt: string }).boundAt,
    );
    const live = JSON.parse(requireFile(join(raw, "live-p-burst-widened.json")));
    const v = verifyLiveRuleset(
      { policyRevision: recompiled.policyRevision, readbackRules: recompiled.readbackRules },
      live,
    );
    if (v.ok || !v.mismatches.some((m) => m.includes("burst"))) {
      problems.push(`widened-burst negative: expected a burst token mismatch, got ok=${v.ok} [${v.mismatches.join("; ")}]`);
    }
  }
  // established-flow saturation: the intact p-burst gate demonstrably dropped
  // over-rate packets mid-flow (counter evidence) and its live snapshot still
  // equals the compiled spec (rate-cap rules before the established accept)
  {
    const g = gateOf("p-burst");
    const spec = NetworkSpecSchema.parse(g.spec);
    const policy = compileEgressPolicy(spec);
    const recompiled = compileJobGate(
      { identity: g.binding as never, spec, policy, topology: topologyOf(g), enforcer: ENFORCER },
      (g.binding as { boundAt: string }).boundAt,
    );
    const live = JSON.parse(requireFile(join(raw, "live-p-burst-after-saturation.json")));
    const v = verifyLiveRuleset(
      { policyRevision: recompiled.policyRevision, readbackRules: recompiled.readbackRules },
      live,
    );
    if (!v.ok) problems.push(`p-burst post-saturation live snapshot: ${v.mismatches.join("; ")}`);
    const drops = (live.nftables as Array<{ rule?: { comment?: string; expr?: Array<{ counter?: { packets?: number } }> } }>)
      .filter((i) => i.rule?.comment === "ecf:deny:rate-cap")
      .flatMap((i) => i.rule?.expr ?? [])
      .reduce((sum, e) => sum + (e.counter?.packets ?? 0), 0);
    if (drops < 1) problems.push(`p-burst saturation: expected dropped over-rate packets on the established flow, got ${drops}`);
  }
}

// 5c) P1-R2-2 multi-proxy budget action: every endpoint gated in both dirs ----
{
  for (const [job, file] of [
    ["p-multiproxy", "live-p-multiproxy-after-budget.json"],
    ["p-multiproxy2", "live-p-multiproxy2-after-budget.json"],
  ] as const) {
    const g = gateOf(job);
    const live = JSON.parse(requireFile(join(raw, file)));
    const denyRules = (live.nftables as Array<{ rule?: { comment?: string; chain?: string; expr?: unknown } }>).filter(
      (i) => (i.rule?.comment ?? "").startsWith(NFT_COMMENT.budgetDeny),
    );
    if (denyRules.length !== 4) {
      problems.push(`${job}: expected exactly 4 live budget-deny rules (2 endpoints x 2 directions), got ${denyRules.length}`);
    }
    const endpoints = (g.topology as { proxyEndpoints: Array<{ ip: string }> }).proxyEndpoints.map((p) => p.ip);
    for (const chain of ["output", "input"] as const) {
      for (const ip of endpoints) {
        const field = chain === "output" ? "daddr" : "saddr";
        const n = denyRules.filter(
          (i) =>
            i.rule?.chain === chain &&
            JSON.stringify(i.rule?.expr ?? []).includes(`"${field}"`) &&
            JSON.stringify(i.rule?.expr ?? []).includes(`"${ip}"`),
        ).length;
        if (n !== 1) problems.push(`${job}: budget-deny cardinality ${chain}/${ip} = ${n}, expected exactly 1`);
      }
    }
  }
}

// 6) fail-close ledgers + watchdog bound (P1-3/P1-4 evidence) -------------------
{
  const failures = requireFile(join(raw, "enforcement-failures.jsonl"))
    .split("\n")
    .filter((l) => l.trim() !== "");
  const meterFail = failures.filter((l) => l.includes("meter-failure") && l.includes('"p-meter"')).length;
  const instFail = failures.filter((l) => l.includes("action-install-failure") && l.includes('"p-instfail"')).length;
  const verifyFail = failures.filter((l) => l.includes("verify-failure") && l.includes('"p-tamper"')).length;
  if (meterFail < 1) problems.push("missing p-meter meter-failure fail-close event");
  if (instFail < 1) problems.push("missing p-instfail action-install-failure fail-close event");
  if (verifyFail < 1) problems.push("missing p-tamper verify-failure fail-close event");

  const watchdog = requireFile(join(raw, "watchdog-events.jsonl"))
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as {
      stalenessMs?: number;
      triggerMs?: number;
      budgetMs?: number;
      allDarkVerified?: boolean;
      jobs?: Array<{ job?: string; method?: string; attempts?: number; cutCompleteMs?: number }>;
    });
  const last = watchdog[watchdog.length - 1];
  if (!last || typeof last.stalenessMs !== "number") {
    problems.push("missing watchdog timing event");
  } else {
    // structural bound: cut-from-last-heartbeat + monitor-cycle cap (400ms)
    if (last.stalenessMs + 400 > (last.budgetMs ?? 3000)) {
      problems.push(`watchdog bound violated: staleness ${last.stalenessMs}ms + cycle cap 400ms > budget`);
    }
    if ((last.triggerMs ?? 2500) > 2600) {
      problems.push(`watchdog trigger threshold drifted: ${last.triggerMs}ms`);
    }
    // P1-R2-4: every cut VERIFIED (deleted/blocked), never a bare marker
    if (last.allDarkVerified !== true) {
      problems.push("watchdog last event not allDarkVerified");
    }
    for (const j of last.jobs ?? []) {
      if (j.method !== "deleted" && j.method !== "blocked") {
        problems.push(`watchdog job ${j.job} cut method unverified: ${j.method}`);
      }
      if (typeof j.cutCompleteMs !== "number") {
        problems.push(`watchdog job ${j.job} missing per-veth verified-cut completion timestamp`);
      }
    }
  }

  // P1-R2-4 injection episode: one-shot deletion failure retried to a
  // VERIFIED cut; persistent failure answered by a VERIFIED kill-switch block
  const wdi = requireFile(join(raw, "watchdog-events-injection.jsonl"))
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { allDarkVerified?: boolean; jobs?: Array<{ job?: string; method?: string; attempts?: number }> });
  const wdiLast = wdi[wdi.length - 1];
  if (!wdiLast || wdiLast.allDarkVerified !== true) {
    problems.push("missing verified injection-episode watchdog event");
  } else {
    const retry = (wdiLast.jobs ?? []).find((j) => j.job === "p-wdretry");
    const block = (wdiLast.jobs ?? []).find((j) => j.job === "p-wdblock");
    if (!retry || retry.method !== "deleted" || (retry.attempts ?? 0) < 2) {
      problems.push(`wdretry record wrong: ${JSON.stringify(retry)}`);
    }
    if (!block || block.method !== "blocked") {
      problems.push(`wdblock record wrong: ${JSON.stringify(block)}`);
    }
  }
}

if (problems.length > 0) {
  console.error("CROSS-VERIFY FAILED:");
  for (const p of problems) console.error(` - ${p}`);
  process.exit(1);
}
console.error("CROSS-VERIFY OK: exact readback (standard+hostile), deny/throttle budget decisions, admission parity + currentness negatives, installer precondition, determinism, fail-close ledgers and watchdog bound all agree");
process.exit(0);
