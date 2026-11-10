/**
 * v0.6.3 E3 PRODUCT acceptance parity (support #828).
 * OFFLINE evidence shape only: never calls git, registry, cloud or DeepSeek.
 * A structurally complete receipt NEVER constitutes an E3 PASS.
 */
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const SHA = /^[a-f0-9]{40}$/;
const HASH = /^[a-f0-9]{64}$/;
const reject = (code) => { throw new Error("E3_PRODUCT_PARITY_REJECTED:" + code); };

function exact(obj, keys, code) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) reject(code + ":object");
  for (const k of keys) if (!Object.hasOwn(obj, k)) reject(code + ":missing_" + k);
  for (const k of Object.keys(obj)) if (!keys.includes(k)) reject(code + ":unexpected_" + k);
}
function safeText(value, code) {
  if (typeof value !== "string" || value.length < 3 || value.length > 512 ||
      value.trim() !== value || /[\r\n]/.test(value) ||
      /^(unknown|placeholder|todo|tbd|none)$/i.test(value)) reject(code);
}
function publicHttps(value, code) {
  safeText(value, code);
  const match = /^https:\/\/([^/@?#:]+)(?::443)?(?:[/?#]|$)/i.exec(value);
  if (!match || value.includes("@") || value.includes("#")) reject(code + ":https");
  const host = match[1].toLowerCase();
  // DNS hostname charset only — spaces/underscores/look-alike junk never pass
  if (!/^[a-z0-9.-]+$/.test(host)) reject(code + ":host_charset");
  if (host === "localhost" || host === "::1" ||
      /\.(?:local|internal|test|invalid|localhost)$/.test(host) ||
      /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host)) reject(code + ":not_external");
}
function privateProxy(value) {
  safeText(value, "plan:cell_proxy");
  const m = /^http:\/\/(\d+\.\d+\.\d+\.\d+):(\d{1,5})$/.exec(value);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) reject("plan:cell_proxy_private");
  const octets = m[1].split(".").map(Number);
  if (octets.some(n => n > 255) ||
      !(octets[0] === 10 ||
       (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
       (octets[0] === 192 && octets[1] === 168))) reject("plan:cell_proxy_private");
}
function witness(value, code) {
  exact(value, ["ref", "sha256"], code);
  safeText(value.ref, code + ":ref");
  if (!/^(github:|ci:|local:)/.test(value.ref)) reject(code + ":ref_scheme");
  if (!HASH.test(value.sha256)) reject(code + ":digest");
}

export function checkPlan(plan) {
  exact(plan, [
    "schema", "version_sha", "external_git_url", "registry_endpoint",
    "registry_location", "deepseek_endpoint", "cell_proxy",
    "worker_private_only", "approval_ref"
  ], "plan");
  if (plan.schema !== "runx/v0.6.3/e3-product-parity-plan/v1" ||
      !SHA.test(plan.version_sha)) reject("plan:version");
  publicHttps(plan.external_git_url, "plan:external_git_url");
  publicHttps(plan.deepseek_endpoint, "plan:deepseek_endpoint");
  safeText(plan.registry_endpoint, "plan:registry_endpoint");
  if (plan.registry_location === "external") {
    publicHttps(plan.registry_endpoint, "plan:registry_endpoint");
  } else if (plan.registry_location === "cell") {
    // Exact RFC1918 IPv4 literal only — a public host that merely STARTS with
    // "10." (e.g. 10.evil.com) is not a Cell address.
    const m = /^https?:\/\/(\d+\.\d+\.\d+\.\d+)(?::\d{1,5})?(?:[/?#]|$)/.exec(plan.registry_endpoint);
    const ok = m != null && (() => {
      const o = m[1].split(".").map(Number);
      if (o.some(n => n > 255)) return false;
      return o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168);
    })();
    if (!ok) reject("plan:registry_cell_address");
  } else reject("plan:registry_location");
  privateProxy(plan.cell_proxy);
  if (plan.worker_private_only !== true) reject("plan:worker_not_private");
  if (typeof plan.approval_ref !== "string" ||
      !/^https:\/\/github\.com\/kaicreator-mm\/runx\/issues\/\d+(?:#issuecomment-\d+)?$/.test(plan.approval_ref))
    reject("plan:approval_ref");
  return plan;
}

export function checkEvidence(plan, evidence, scope = "v01") {
  checkPlan(plan);
  if (scope !== "v01" && scope !== "v03") reject("scope");
  exact(evidence, [
    "schema", "version_sha", "external_clone", "registry_read",
    "proxy_connect", "false_ready", "deepseek_call"
  ], "evidence");
  if (evidence.schema !== "runx/v0.6.3/e3-product-parity-evidence/v1" ||
      evidence.version_sha !== plan.version_sha) reject("evidence:version");

  const clone = evidence.external_clone;
  exact(clone, ["source", "cloned_sha", "private_repository", "via_cell_proxy", "proof"], "clone");
  if (clone.source !== plan.external_git_url || clone.cloned_sha !== plan.version_sha ||
      clone.private_repository !== true || clone.via_cell_proxy !== true)
    reject("clone:real_external_upstream_required");
  witness(clone.proof, "clone:proof");

  const registry = evidence.registry_read;
  exact(registry, ["endpoint", "location", "actual_read", "proof"], "registry");
  if (registry.endpoint !== plan.registry_endpoint ||
      registry.location !== plan.registry_location || registry.actual_read !== true)
    reject("registry:actual_read");
  witness(registry.proof, "registry:proof");

  const connect = evidence.proxy_connect;
  exact(connect, ["proxy", "target", "connect_succeeded", "proof"], "connect");
  if (connect.proxy !== plan.cell_proxy || connect.target !== plan.external_git_url ||
      connect.connect_succeeded !== true) reject("connect:actual_https_connect");
  witness(connect.proof, "connect:proof");

  const guard = evidence.false_ready;
  exact(guard, ["proxy_failure_injected", "ready_denied", "worker_created", "proof"], "false_ready");
  if (guard.proxy_failure_injected !== true || guard.ready_denied !== true ||
      guard.worker_created !== false) reject("false_ready:admission");
  witness(guard.proof, "false_ready:proof");

  if (scope === "v03") {
    const model = evidence.deepseek_call;
    exact(model, ["endpoint", "actual_response", "via_cell_proxy", "proof"], "model");
    if (model.endpoint !== plan.deepseek_endpoint || model.actual_response !== true ||
        model.via_cell_proxy !== true) reject("model:real_external_call_required");
    witness(model.proof, "model:proof");
  } else if (evidence.deepseek_call !== null) {
    reject("model:unexpected_for_v01");
  }

  return Object.freeze({
    verdict: "STRUCTURALLY_COMPLETE_NOT_E3_ATTESTED",
    scope, version_sha: plan.version_sha,
    external_private_clone: "EVIDENCE_REFERENCED_NOT_AUTHENTICATED",
    registry_read: "EVIDENCE_REFERENCED_NOT_AUTHENTICATED",
    cell_proxy_connect: "EVIDENCE_REFERENCED_NOT_AUTHENTICATED",
    deepseek: scope === "v03" ? "EVIDENCE_REFERENCED_NOT_AUTHENTICATED" : "NOT_CHECKED"
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    if (process.argv.length !== 5) reject("usage:node check-product-parity.mjs v01|v03 PLAN.json EVIDENCE.json");
    const plan = JSON.parse(await readFile(process.argv[3], "utf8"));
    const evidence = JSON.parse(await readFile(process.argv[4], "utf8"));
    console.log(JSON.stringify(checkEvidence(plan, evidence, process.argv[2]), null, 2));
  })().catch(e => { console.error(e.message); process.exitCode = 1; });
}
