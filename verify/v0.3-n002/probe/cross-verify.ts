/**
 * cross-verify.ts — N002 F3 probe cross-verification (host-side, disposable).
 *
 * Re-checks the LIVE evidence captured during the probe run through the REAL
 * @ecf/network verifiers — not the enforcer's bash mirrors:
 *   1. verifyLiveRuleset: the live ruleset JSON captured inside the job
 *      namespace right after install must structurally equal the compiled
 *      expectation (policy drop, revision tag, metadata denies, exact allows).
 *   2. parseGateCounters + decideBudgetAction: the post-threshold live JSON
 *      must show external bytes >= budget and exactly one budget-deny rule.
 *   3. evaluateAdmission: for every decisive admission case, the TS verdict
 *      must equal the enforcer's logged decision (fail-closed parity).
 *   4. compiler determinism: recompiling must reproduce the exact ruleset
 *      bytes and policy revision recorded in the run.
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
  return readFileSync(p, "utf8");
}
function gateOf(job: string): Record<string, unknown> {
  return JSON.parse(requireFile(join(dist, job, "gate.json")));
}
function topologyOf(g: Record<string, unknown>): JobGateTopology {
  // reconstruct the compile topology from the manifest constants
  return {
    seq: g.scenario ? (g.scenario as { seq: number }).seq : 1,
    resolverIps: [(g.addr as { resolver: string }).resolver],
    proxyEndpoints:
      (g.addr as { useSquid?: boolean }).useSquid
        ? [{ ip: (g.addr as { proxyIp: string }).proxyIp, port: (g.addr as { proxyPort: number }).proxyPort }]
        : [],
    internalCidrs: ["172.28.0.0/24"],
  };
}

// 1) live ruleset structural verification (post-install snapshot) -------------
{
  const g = gateOf("p-allow");
  const live = JSON.parse(requireFile(join(raw, "live-p-allow-after-install.json")));
  const v = verifyLiveRuleset(
    {
      policyRevision: g.policyRevision as string,
      topology: topologyOf(g),
      egressClass: (g.scenario as { egressClass: string }).egressClass,
    },
    live,
  );
  if (!v.ok) problems.push(`verifyLiveRuleset(p-allow post-install): ${v.mismatches.join("; ")}`);
}

// 2) counters + budget decision on the post-threshold snapshot ----------------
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
  const denyRules = (live.nftables as Array<{ rule?: { comment?: string } }>).filter(
    (i) => (i.rule?.comment ?? "").startsWith(NFT_COMMENT.budgetDeny),
  );
  if (denyRules.length !== 1) problems.push(`expected exactly 1 live budget-deny rule, got ${denyRules.length}`);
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
      binding,
      hardCostCapability: { registered: false, capabilityId: null },
    });
    const loggedReason = byJob.get(job);
    if (loggedReason !== decision.reason) {
      problems.push(`admission parity ${job}: enforcer=${loggedReason} ts=${decision.reason}`);
    }
  }
}

// 4) compiler determinism end-to-end -------------------------------------------
{
  for (const job of ["p-allow", "p-none", "p-term", "p-stale", "p-reg"]) {
    const g = gateOf(job);
    const spec = NetworkSpecSchema.parse(g.spec);
    const policy = compileEgressPolicy(spec);
    const recompiled = compileJobGate(
      {
        identity: g.binding as never,
        spec,
        policy,
        topology: topologyOf(g),
        enforcer: { enforcerId: "ecf-enf-probe-w1", enforcerRevision: "n002-f3-probe-1", heartbeatTimeoutMs: 3000 },
      },
      (g.binding as { boundAt: string }).boundAt,
    );
    const distRuleset = readFileSync(join(dist, job, "gate.nft"), "utf8");
    if (recompiled.ruleset !== distRuleset) problems.push(`determinism: recompiled ruleset differs for ${job}`);
    if (recompiled.policyRevision !== g.policyRevision) problems.push(`determinism: revision differs for ${job}`);
  }
}

if (problems.length > 0) {
  console.error("CROSS-VERIFY FAILED:");
  for (const p of problems) console.error(` - ${p}`);
  process.exit(1);
}
console.error("CROSS-VERIFY OK: live ruleset, counters/budget decision, admission parity and determinism all agree");
process.exit(0);
