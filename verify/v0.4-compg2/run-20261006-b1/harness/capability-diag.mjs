// COMP2 diag: the workspace_contract_version coherence between the API002
// create pin (ENV002 environment row -> ENV003 required capability) and the
// REAL node agent's advertised capability (environmentCapabilityFromOci over
// OciGatedRuntime.capabilityDescriptor) at candidate C.
import path from "node:path";
import { pathToFileURL } from "node:url";
const root = process.env.RUNX;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const contracts = await import(f("packages/contracts/src/index.ts"));
const { WORKSPACE_CONTRACT_VERSION, CHK001_CONTRACT_VERSION } = contracts;
const { OciGatedRuntime } = await import(f("packages/node-agent/src/oci-gated-runtime.ts"));
const { HostCommandExecutor } = await import(f("packages/network/src/index.ts"));
const { environmentCapabilityFromOci } = await import(f("packages/node-agent/src/environment-runner.ts"));
const { environmentCapabilitySatisfies } = await import(f("packages/contracts/src/environment-command.ts"));

const oci = new OciGatedRuntime({
  executor: new HostCommandExecutor(),
  holderImage: "busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e",
});
const advertised = environmentCapabilityFromOci(oci);
const required = {
  protocol: "runx-environment",
  protocol_version: "1",
  workspace_contract_version: WORKSPACE_CONTRACT_VERSION, // what handleEnvironmentCreate pins into the ENV002 row
  checkpoint_contract_version: CHK001_CONTRACT_VERSION,
  platform: "linux/amd64",
  network_enforcer: "n001-netns-nft",
  oci_runtime: "net001-gated-oci",
};
console.log(JSON.stringify({
  gateway_create_pin: WORKSPACE_CONTRACT_VERSION,
  node_advertised: advertised.workspace_contract_version,
  checkpoint_both: CHK001_CONTRACT_VERSION,
  satisfies: environmentCapabilitySatisfies(advertised, required),
}, null, 2));
