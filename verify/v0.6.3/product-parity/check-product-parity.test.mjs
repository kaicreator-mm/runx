import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkPlan, checkEvidence } from "./check-product-parity.mjs";

const sha = "a".repeat(40);
const digest = "b".repeat(64);
const proof = (id) => ({ ref: "local:synthetic-" + id, sha256: digest });

function sample(scope = "v01") {
  const plan = {
    schema: "runx/v0.6.3/e3-product-parity-plan/v1",
    version_sha: sha,
    external_git_url: "https://github.com/kaicreator-mm/runx.git",
    registry_endpoint: "http://172.30.0.10:4873",
    registry_location: "cell",
    deepseek_endpoint: "https://api.deepseek.com/v1",
    cell_proxy: "http://172.30.0.10:3128",
    worker_private_only: true,
    approval_ref: "https://github.com/kaicreator-mm/runx/issues/659#issuecomment-12345"
  };
  const evidence = {
    schema: "runx/v0.6.3/e3-product-parity-evidence/v1",
    version_sha: sha,
    external_clone: {
      source: plan.external_git_url, cloned_sha: sha, private_repository: true,
      via_cell_proxy: true, proof: proof("clone")
    },
    registry_read: {
      endpoint: plan.registry_endpoint, location: "cell", actual_read: true, proof: proof("registry")
    },
    proxy_connect: {
      proxy: plan.cell_proxy, target: plan.external_git_url,
      connect_succeeded: true, proof: proof("connect")
    },
    false_ready: {
      proxy_failure_injected: true, ready_denied: true,
      worker_created: false, proof: proof("guard")
    },
    deepseek_call: scope === "v03" ? {
      endpoint: plan.deepseek_endpoint, actual_response: true,
      via_cell_proxy: true, proof: proof("model")
    } : null
  };
  return { plan, evidence };
}
function refuses(change, expected, scope = "v01") {
  const {plan, evidence} = sample(scope);
  change(plan, evidence);
  assert.throws(
    () => checkEvidence(plan, evidence, scope),
    new RegExp("E3_PRODUCT_PARITY_REJECTED:.*" + expected)
  );
}

describe("v0.6.3 E3 product parity — all witnesses here are synthetic, NOT E3", () => {
  it("returns structural-only, never network/production PASS for V01", () => {
    const {plan, evidence} = sample();
    assert.equal(checkPlan(plan), plan);
    assert.equal(checkEvidence(plan, evidence).verdict, "STRUCTURALLY_COMPLETE_NOT_E3_ATTESTED");
  });
  it("V03 requires an actual outbound model response witness", () => {
    const {plan,evidence} = sample("v03");
    assert.equal(checkEvidence(plan,evidence,"v03").deepseek, "EVIDENCE_REFERENCED_NOT_AUTHENTICATED");
    refuses((p,e) => e.deepseek_call = null, "model:object", "v03");
    refuses((p,e) => e.deepseek_call.actual_response = false, "model:real_external_call_required", "v03");
    refuses((p,e) => e.deepseek_call.via_cell_proxy = false, "model:real_external_call_required", "v03");
  });
  it("rejects a Cell-local git mirror substituting for private external clone", () =>
    refuses((p,e) => e.external_clone.source = "http://172.30.0.10/git/runx.git",
      "clone:real_external_upstream_required"));
  it("rejects putting Cell-local git mirror into the approved plan", () =>
    refuses((p,e) => p.external_git_url = "http://172.30.0.10/git/runx.git",
      "plan:external_git_url"));
  it("rejects no real proxy CONNECT", () =>
    refuses((p,e) => e.proxy_connect.connect_succeeded = false, "connect:actual_https_connect"));
  it("rejects falsely claiming a direct outbound clone bypassed the Cell proxy", () =>
    refuses((p,e) => e.external_clone.via_cell_proxy = false, "clone:real_external_upstream_required"));
  it("allows a real Cell-local registry only when explicitly declared", () => {
    const {plan,evidence} = sample();
    assert.equal(checkEvidence(plan,evidence).registry_read, "EVIDENCE_REFERENCED_NOT_AUTHENTICATED");
    evidence.registry_read.location = "external";
    assert.throws(() => checkEvidence(plan,evidence), /registry:actual_read/);
  });
  it("rejects missing actual registry read", () =>
    refuses((p,e) => e.registry_read.actual_read = false, "registry:actual_read"));
  it("rejects unguarded false-ready after proxy failure", () =>
    refuses((p,e) => e.false_ready.ready_denied = false, "false_ready:admission"));
  it("rejects paid acquisition under deliberate proxy failure", () =>
    refuses((p,e) => e.false_ready.worker_created = true, "false_ready:admission"));
  it("rejects public worker config", () =>
    refuses((p,e) => p.worker_private_only = false, "plan:worker_not_private"));
  it("rejects unapproved external proxy and private address mistakes", () =>
    refuses((p,e) => p.cell_proxy = "http://8.8.8.8:3128", "plan:cell_proxy_private"));
  it("rejects a public host masquerading as a Cell registry (10.evil.com)", () =>
    refuses((p,e) => p.registry_endpoint = "http://10.evil.com:4873", "plan:registry_cell_address"));
  it("rejects non-DNS junk hosts in external endpoints", () => {
    refuses((p,e) => p.external_git_url = "https://github.com%20.evil.org/x.git", "plan:external_git_url");
    refuses((p,e) => p.deepseek_endpoint = "https://api_deepseek.example/", "plan:deepseek_endpoint");
  });
  it("rejects secret-like extra fields (fail closed)", () =>
    refuses((p,e) => e.token = "not-allowed", "evidence:unexpected_token"));
  it("rejects unsupported proof references and no digest", () => {
    refuses((p,e) => e.external_clone.proof.ref = "https://example.org/claim", "ref_scheme");
    refuses((p,e) => e.external_clone.proof.sha256 = "", "digest");
  });
  it("rejects SHA divergence between clone and exact version", () =>
    refuses((p,e) => e.external_clone.cloned_sha = "c".repeat(40), "clone:real_external_upstream_required"));
  it("rejects a V03 model witness passed to V01 scope", () =>
    refuses((p,e) => e.deepseek_call = {endpoint:p.deepseek_endpoint}, "model:unexpected_for_v01"));
  it("rejects stale/mismatched evidence version", () =>
    refuses((p,e) => e.version_sha = "c".repeat(40), "evidence:version"));
});
