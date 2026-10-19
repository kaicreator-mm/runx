/** Debug helper: print the exact product-compiled gate ruleset for the
 * q03r cell-host route intent (deterministic — same bytes the driver installs). */
import { compileEgressPolicy } from "../../packages/contracts/src/index.ts";
import { compileJobGate } from "../../packages/network/src/job-gate.ts";

const SPEC = { egress_class: "registries", allowlist: [], budget_action: "deny" };
const TOPOLOGY = {
  seq: 249,
  resolverIps: ["10.220.79.53"],
  proxyEndpoints: [{ ip: "10.221.249.1", port: 13138 }],
  internalCidrs: ["172.31.79.11/32"],
  metadataEndpoints: [],
};
const ENFORCER = { enforcerId: "ecf-enf-q03r", enforcerRevision: "cellhost-r1", heartbeatTimeoutMs: 60_000 };
const gate = compileJobGate(
  { identity: { jobId: "q03r-nfshost", leaseId: "q03r-lease-1", epoch: 1 }, spec: SPEC, policy: compileEgressPolicy(SPEC), topology: TOPOLOGY, enforcer: ENFORCER },
  new Date().toISOString(),
);
process.stdout.write(gate.ruleset);
