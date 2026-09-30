#!/usr/bin/env node
// validate-worker-manifest.mjs — canonical worker-image provenance gate (I001).
//
// Modes:
//   --mode build (explicit)  build-time manifest: everything except the cloud
//                            binding; provider_import.status must be "pending".
//   --mode bound (default)   sealed final manifest: strict acceptance. An
//                            imported image with a missing/nullable binding is
//                            a provenance failure, exactly like a "smoke-only"
//                            placeholder — strict mode rejects it.
//
// In bound mode the embedded NodeImage revision must be internally consistent
// with the rest of the manifest: its digest must equal the output qcow2
// SHA256, its images[] must contain the exact provider/region/provider_image_id
// triple, and its build_source must cite the exact candidate source_repo_sha.
// `collectManifestErrors` is exported so the sealer reuses the exact same
// rules; the CLI runs only when this file is executed directly.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const sha256Re = /^[0-9a-f]{64}$/;
const sha512Re = /^[0-9a-f]{128}$/;
const sha40Re = /^[0-9a-f]{40}$/;
const nonempty = (v) => typeof v === "string" && v.length > 0;

export function collectManifestErrors(m, mode) {
  const errors = [];
  const req = (cond, message) => {
    if (!cond) errors.push(message);
  };

  req(m.manifest_version === "1", "manifest_version must be 1");
  req(nonempty(m.built_at), "built_at required");
  req(sha40Re.test(String(m.source_repo_sha ?? "")), "source_repo_sha must be exact 40-hex SHA");
  req(nonempty(m.build_script?.path), "build_script.path required");
  req(sha256Re.test(String(m.build_script?.sha256 ?? "")), "build_script.sha256 required");
  req(nonempty(m.base_image?.url), "base_image.url required");
  req(nonempty(m.base_image?.declared_version), "base_image.declared_version required");
  req(sha512Re.test(String(m.base_image?.trusted_sha512 ?? "")), "base_image.trusted_sha512 required");
  req(nonempty(m.base_image?.checksum_source), "base_image.checksum_source required");
  req(sha256Re.test(String(m.base_image?.sha256 ?? "")), "base_image.sha256 required");
  req(m.base_image?.trust_model === "pinned_official_sha512_verified_before_mutation", "base_image.trust_model must record the pinned pre-mutation SHA512 gate");
  req(nonempty(m.base_image?.transport?.source_url), "base_image.transport.source_url required");
  req(typeof m.base_image?.transport?.mirror === "boolean", "base_image.transport.mirror must be boolean");
  req(nonempty(m.base_image?.transport?.sidecar_status), "base_image.transport.sidecar_status required");
  req(Number.isInteger(m.inputs?.disk_gib) && m.inputs.disk_gib > 0, "inputs.disk_gib required");
  for (const k of ["agent_version", "node_version", "go_version", "plugin_git_version", "pnpm_version"]) {
    req(nonempty(m.inputs?.[k]), `inputs.${k} required`);
  }
  req(sha256Re.test(String(m.inputs?.public_key_input_digest ?? "")), "inputs.public_key_input_digest required");
  req(Array.isArray(m.inputs?.alpine_apk_repositories) && m.inputs.alpine_apk_repositories.length > 0, "inputs.alpine_apk_repositories required");

  const artifacts = Array.isArray(m.inputs?.artifacts) ? m.inputs.artifacts : [];
  req(artifacts.length === 5, "inputs.artifacts must contain exactly the five pinned external tool inputs");
  const expectedNames = new Set(["node", "go", "plugin-git", "woodpecker-agent", "pnpm"]);
  const seen = new Set();
  for (const [i, x] of artifacts.entries()) {
    req(nonempty(x?.name), `inputs.artifacts[${i}].name required`);
    req(nonempty(x?.version), `inputs.artifacts[${i}].version required`);
    req(nonempty(x?.url), `inputs.artifacts[${i}].url required`);
    req(sha256Re.test(String(x?.sha256 ?? "")), `inputs.artifacts[${i}].sha256 required`);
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
  req(m.validation?.static_checks?.includes("authorized_keys_structure") === true, "validation must record authorized_keys_structure");

  req(nonempty(m.build_host?.os), "build_host.os required");
  req(nonempty(m.build_host?.arch), "build_host.arch required");
  req(nonempty(m.build_host?.qemu_img_version), "build_host.qemu_img_version required");
  req(nonempty(m.output?.local_file), "output.local_file required");
  req(sha256Re.test(String(m.output?.sha256 ?? "")), "output.sha256 required");
  req(m.output?.format === "qcow2", "output.format must be qcow2");
  req(Number.isInteger(m.output?.virtual_size) && m.output.virtual_size > 0, "output.virtual_size required");
  req(Array.isArray(m.validation?.static_checks) && m.validation.static_checks.length > 0, "validation.static_checks required");

  // -- provider binding -------------------------------------------------------
  const pi = m.provider_import ?? {};
  if (mode === "build") {
    req(pi.status === "pending", "build manifest must carry provider_import.status=pending");
    for (const k of ["provider", "region", "provider_image_id", "node_image_revision_id"]) {
      req(pi[k] == null, `build manifest must leave provider_import.${k} null (binding happens at seal time)`);
    }
  } else {
    req(pi.status === "bound", "sealed manifest must carry provider_import.status=bound (unbound images are provenance failures)");
    req(nonempty(pi.provider), "provider_import.provider required (bound)");
    req(nonempty(pi.region), "provider_import.region required (bound)");
    req(nonempty(pi.provider_image_id) && !/\s/.test(pi.provider_image_id), "provider_import.provider_image_id required (bound)");
    req(nonempty(pi.node_image_revision_id) && !/\s/.test(pi.node_image_revision_id), "provider_import.node_image_revision_id required (bound)");
    req(nonempty(pi.instance_id) && !/\s/.test(pi.instance_id), "provider_import.instance_id required (bound): the real instance booted from this image");
    req(sha256Re.test(String(m.build_manifest_sha256 ?? "")), "build_manifest_sha256 required (bound): digest of the sealed build-time manifest");
    req(nonempty(m.sealed_at), "sealed_at required (bound)");

    const rev = m.node_image_revision;
    req(rev != null && typeof rev === "object", "node_image_revision required (bound)");
    if (rev && typeof rev === "object") {
      req(rev.revision_id === pi.node_image_revision_id, "node_image_revision.revision_id must equal provider_import.node_image_revision_id");
      req(rev.digest === m.output?.sha256, "node_image_revision.digest must equal output.sha256 (revision binds the exact image bytes)");
      req(typeof rev.build_source === "string" && rev.build_source.includes(m.source_repo_sha), "node_image_revision.build_source must cite the exact candidate source_repo_sha");
      req(Array.isArray(rev.images) && rev.images.some(
        (e) => e?.provider === pi.provider && e?.region === pi.region && e?.image_id === pi.provider_image_id,
      ), "node_image_revision.images must contain the exact provider/region/provider_image_id triple");
    }
    req(nonempty(m.validation?.boot_smoke_ref), "validation.boot_smoke_ref required (bound)");
  }

  const serialized = JSON.stringify(m);
  for (const forbidden of ["PRIVATE KEY", "ECF_ADMIN_TOKEN", "ACCESS_KEY_SECRET", "SECRET_ACCESS_KEY", "Bearer "]) {
    req(!serialized.includes(forbidden), `manifest contains forbidden secret marker: ${forbidden}`);
  }
  req(!/ssh-(?:ed25519|rsa)\s+[A-Za-z0-9+/=]{20,}/.test(serialized), "manifest must not contain raw SSH public-key material; record digest only");

  return errors;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const argv = process.argv.slice(2);
  let mode = "bound";
  let path = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--mode") mode = argv[++i];
    else if (!argv[i].startsWith("--")) path = argv[i];
  }
  if (!path || !["build", "bound"].includes(mode)) {
    console.error("usage: node scripts/image/validate-worker-manifest.mjs <manifest.json> [--mode build|bound]");
    process.exit(2);
  }
  let m;
  try {
    m = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    console.error(`manifest: invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const errors = collectManifestErrors(m, mode);
  if (errors.length) {
    errors.forEach((e) => console.error(`manifest: ${e}`));
    process.exit(1);
  }
  console.log(`manifest: PASS ${path} (mode=${mode})`);
}
