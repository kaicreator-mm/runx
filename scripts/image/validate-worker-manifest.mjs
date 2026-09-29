#!/usr/bin/env node
import { readFileSync } from "node:fs";

const path = process.argv[2];
if (!path) {
  console.error("usage: node scripts/image/validate-worker-manifest.mjs <manifest.json>");
  process.exit(2);
}

let m;
try {
  m = JSON.parse(readFileSync(path, "utf8"));
} catch (err) {
  console.error(`manifest: invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const errors = [];
const sha256 = /^[0-9a-f]{64}$/;
const sha512 = /^[0-9a-f]{128}$/;
const sha40 = /^[0-9a-f]{40}$/;
const nonempty = (v) => typeof v === "string" && v.length > 0;

function req(cond, message) {
  if (!cond) errors.push(message);
}

req(m.manifest_version === "1", "manifest_version must be 1");
req(nonempty(m.built_at), "built_at required");
req(sha40.test(String(m.source_repo_sha ?? "")), "source_repo_sha must be exact 40-hex SHA");
req(nonempty(m.build_script?.path), "build_script.path required");
req(sha256.test(String(m.build_script?.sha256 ?? "")), "build_script.sha256 required");
req(nonempty(m.base_image?.url), "base_image.url required");
req(nonempty(m.base_image?.declared_version), "base_image.declared_version required");
req(sha512.test(String(m.base_image?.trusted_sha512 ?? "")), "base_image.trusted_sha512 required");
req(nonempty(m.base_image?.checksum_source), "base_image.checksum_source required");
req(sha256.test(String(m.base_image?.sha256 ?? "")), "base_image.sha256 required");
req(Number.isInteger(m.inputs?.disk_gib) && m.inputs.disk_gib > 0, "inputs.disk_gib required");
for (const k of ["agent_version", "node_version", "go_version", "plugin_git_version"]) {
  req(nonempty(m.inputs?.[k]), `inputs.${k} required`);
}
req(sha256.test(String(m.inputs?.public_key_input_digest ?? "")), "inputs.public_key_input_digest required");

const artifacts = Array.isArray(m.inputs?.artifacts) ? m.inputs.artifacts : [];
req(artifacts.length === 4, "inputs.artifacts must contain exactly the four pinned external tool inputs");
const expectedNames = new Set(["node", "go", "plugin-git", "woodpecker-agent"]);
const seen = new Set();
for (const [i, x] of artifacts.entries()) {
  req(nonempty(x?.name), `inputs.artifacts[${i}].name required`);
  req(nonempty(x?.version), `inputs.artifacts[${i}].version required`);
  req(nonempty(x?.url), `inputs.artifacts[${i}].url required`);
  req(sha256.test(String(x?.sha256 ?? "")), `inputs.artifacts[${i}].sha256 required`);
  req(x?.verification === "sha256", `inputs.artifacts[${i}].verification must be sha256`);
  req(nonempty(x?.checksum_source), `inputs.artifacts[${i}].checksum_source required`);
  if (nonempty(x?.name)) {
    req(expectedNames.has(x.name), `unexpected artifact name: ${x.name}`);
    req(!seen.has(x.name), `duplicate artifact name: ${x.name}`);
    seen.add(x.name);
  }
}
for (const name of expectedNames) req(seen.has(name), `missing pinned artifact: ${name}`);
req(m.validation?.static_checks?.includes("all_external_tool_sha256_verified") === true, "validation must record all_external_tool_sha256_verified");

req(nonempty(m.build_host?.os), "build_host.os required");
req(nonempty(m.build_host?.arch), "build_host.arch required");
req(nonempty(m.build_host?.qemu_img_version), "build_host.qemu_img_version required");
req(nonempty(m.output?.local_file), "output.local_file required");
req(sha256.test(String(m.output?.sha256 ?? "")), "output.sha256 required");
req(m.output?.format === "qcow2", "output.format must be qcow2");
req(Number.isInteger(m.output?.virtual_size) && m.output.virtual_size > 0, "output.virtual_size required");
req(Array.isArray(m.validation?.static_checks) && m.validation.static_checks.length > 0, "validation.static_checks required");

const serialized = JSON.stringify(m);
for (const forbidden of ["PRIVATE KEY", "ECF_ADMIN_TOKEN", "ACCESS_KEY_SECRET", "SECRET_ACCESS_KEY", "Bearer "]) {
  req(!serialized.includes(forbidden), `manifest contains forbidden secret marker: ${forbidden}`);
}
req(!/ssh-(?:ed25519|rsa)\s+[A-Za-z0-9+/=]{20,}/.test(serialized), "manifest must not contain raw SSH public-key material; record digest only");

if (errors.length) {
  errors.forEach((e) => console.error(`manifest: ${e}`));
  process.exit(1);
}
console.log(`manifest: PASS ${path}`);
