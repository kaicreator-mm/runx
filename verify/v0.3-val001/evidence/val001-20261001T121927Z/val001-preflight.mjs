/**
 * VAL001 preflight — PURE-compile validation of the exact harness import graph
 * on the controller host AND on the instance (no kernel, no cloud). Proves:
 *   - every symbol the VAL001 harness imports exists and loads via node type
 *     stripping (same mechanism used on the instance), including the INT001
 *     additions (HostNetworkProvisioner / ProvisionedGateBoundary /
 *     ProductionGateBoundary);
 *   - the compiled ruleset for the VAL001 topology carries the frozen metadata
 *     drops (100.100.100.200 + 169.254.169.254) and the proxy allow rules;
 *   - the admission refusal functions behave per frozen N001 semantics.
 * Run: node val001-preflight.mjs
 */
import { compileJobGate, jobGateAddrs, jobGateNetnsName, evaluateAdmission, installPrecondition } from "./packages/network/src/job-gate.ts";
import { GateRuntime, HostCommandExecutor, watchdogSweep, verifyLiveRuleset } from "./packages/network/src/index.ts";
import { NetworkSpecSchema, compileEgressPolicy } from "./packages/contracts/src/index.ts";
import { HostNetworkProvisioner, ProvisionedGateBoundary } from "./packages/node-agent/src/host-provision.ts";
import { ProductionGateBoundary } from "./packages/node-agent/src/gate.ts";
import { EcfError } from "@ecf/contracts";

let bad = 0;
const check = (name, ok, detail = "") => {
  if (!ok) bad += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` :: ${detail}` : ""}`);
};

const topology = {
  seq: 11,
  resolverIps: ["100.100.2.136", "100.100.2.138"],
  proxyEndpoints: [{ ip: jobGateAddrs(11).gateway, port: 13128 }],
  internalCidrs: [],
  metadataEndpoints: [],
};
const identity = { jobId: "val001-preflight-job", leaseId: "val001-preflight-lease", epoch: 1 };
const spec = NetworkSpecSchema.parse({ egress_class: "registries", allowlist: [], budget_action: "deny", max_external_bytes: 100_000_000 });
const enforcer = { enforcerId: "enf-preflight", enforcerRevision: "pf-1", heartbeatTimeoutMs: 500 };

const policy = compileEgressPolicy(spec);
const gate = compileJobGate({ identity, spec, policy, topology, enforcer }, "2026-10-01T00:00:00Z");
const gate2 = compileJobGate({ identity, spec, policy, topology, enforcer }, "2026-10-01T00:00:00Z");
check("compile deterministic", gate.ruleset === gate2.ruleset && gate.policyRevision === gate2.policyRevision);
check("ruleset drops Aliyun metadata 100.100.100.200", gate.ruleset.includes("100.100.100.200"));
check("ruleset drops generic metadata 169.254.169.254", gate.ruleset.includes("169.254.169.254"));
check("ruleset allows scoped proxy endpoint", gate.ruleset.includes(jobGateAddrs(11).gateway));
check("netns naming", jobGateNetnsName(identity) === "ecf-j-val001-preflight-job", jobGateNetnsName(identity));

const dec = evaluateAdmission({
  requested: { egressClass: "registries", maxExternalBytes: 1000, maxExternalCost: 5 },
  identity,
  expected: { policyRevision: gate.policyRevision, enforcerId: enforcer.enforcerId, enforcerRevision: enforcer.enforcerRevision },
  binding: null,
  live: { rulesetVerified: true, heartbeatAgeMs: 0, heartbeatBudgetMs: 500 },
  hardCostCapability: { registered: false, capabilityId: null },
});
check("evaluateAdmission cost refusal first", dec.decision === "REFUSED" && dec.reason === "REFUSED_UNSUPPORTED_HARD_COST");
const pre = installPrecondition({ max_external_cost: 5 }, { registered: false, capabilityId: null });
check("installPrecondition cost refusal", pre.ok === false && pre.reason === "REFUSED_UNSUPPORTED_HARD_COST");

check("GateRuntime class present", typeof GateRuntime === "function");
check("HostCommandExecutor class present", typeof HostCommandExecutor === "function");
check("watchdogSweep fn present", typeof watchdogSweep === "function");
check("verifyLiveRuleset fn present", typeof verifyLiveRuleset === "function");
// INT001 additions present
check("HostNetworkProvisioner class present", typeof HostNetworkProvisioner === "function");
check("ProvisionedGateBoundary class present", typeof ProvisionedGateBoundary === "function");
check("ProductionGateBoundary class present", typeof ProductionGateBoundary === "function");
check("EcfError class present (fail-closed refusal carrier)", typeof EcfError === "function");
const p = new HostNetworkProvisioner({ exec: async () => ({ code: 1, stdout: "", stderr: "preflight-seam" }) }, { persistSysctl: false });
const pv = await p.verify();
check("HostNetworkProvisioner.verify() fail-closed on broken executor", pv.ok === false && pv.ipForward === false && pv.masquerade === false, pv.detail.slice(0, 120));

console.log(`\nPREFLIGHT ${bad === 0 ? "PASS" : "FAIL"} (${bad} failing)`);
process.exit(bad === 0 ? 0 : 1);
