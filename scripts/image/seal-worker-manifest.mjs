#!/usr/bin/env node
// seal-worker-manifest.mjs — bind a built worker image to its cloud identity
// (I001 P1-1). After the provider import AND the formal Control-Plane
// NodeImage revision registration AND the real guest boot smoke, this script
// seals the build-time (pending) manifest into the auditable final artifact:
//
//   build manifest (pending) --sha256--> sealed manifest (bound)
//   sealed.provider_import.provider_image_id   = real imported provider image
//   sealed.node_image_revision                 = the registered CP revision
//   sealed.node_image_revision.digest          = output qcow2 SHA256 (enforced)
//   sealed.node_image_revision.build_source     ⊇ candidate source_repo_sha (enforced)
//   sealed.node_image_revision.images            ∋ {provider, region, image_id} (enforced)
//   sealed.provider_import.instance_id          = the real instance that booted
//
// Fail closed: any inconsistency between the revision, the provider image and
// the manifest aborts the seal. No secrets are written.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { collectManifestErrors, collectChronologyErrors } from "./validate-worker-manifest.mjs";

function die(msg) {
  console.error(`seal: ${msg}`);
  process.exit(1);
}

const tsRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const sha256Re = /^[0-9a-f]{64}$/;

function parseArgs(argv) {
  const out = {
    manifest: null, revision: null, provider: null, region: null, providerImageId: null,
    instanceId: null, bootRef: null, out: null,
    ossBucket: null, ossKey: null, ossBytes: null, ossSha256: null, ossVerifiedAt: null,
    imageCreatedAt: null, instanceCreatedAt: null, guestValidatedAt: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--provider") out.provider = argv[++i];
    else if (a === "--region") out.region = argv[++i];
    else if (a === "--provider-image-id") out.providerImageId = argv[++i];
    else if (a === "--instance-id") out.instanceId = argv[++i];
    else if (a === "--revision") out.revision = argv[++i];
    else if (a === "--boot-evidence-ref") out.bootRef = argv[++i];
    else if (a === "--oss-bucket") out.ossBucket = argv[++i];
    else if (a === "--oss-key") out.ossKey = argv[++i];
    else if (a === "--oss-bytes") out.ossBytes = argv[++i];
    else if (a === "--oss-sha256") out.ossSha256 = argv[++i];
    else if (a === "--oss-verified-at") out.ossVerifiedAt = argv[++i];
    else if (a === "--image-created-at") out.imageCreatedAt = argv[++i];
    else if (a === "--instance-created-at") out.instanceCreatedAt = argv[++i];
    else if (a === "--guest-validated-at") out.guestValidatedAt = argv[++i];
    else if (a === "--out") out.out = argv[++i];
    else if (!a.startsWith("--")) out.manifest = a;
  }
  return out;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2));
  for (const [k, v] of Object.entries({
    manifest: args.manifest,
    revision: args.revision,
    provider: args.provider,
    region: args.region,
    provider_image_id: args.providerImageId,
    instance_id: args.instanceId,
    oss_bucket: args.ossBucket,
    oss_object_key: args.ossKey,
    oss_object_bytes: args.ossBytes,
    oss_object_sha256: args.ossSha256,
    oss_verified_at: args.ossVerifiedAt,
    image_created_at: args.imageCreatedAt,
    instance_created_at: args.instanceCreatedAt,
    guest_validated_at: args.guestValidatedAt,
  })) {
    if (!v || /\s/.test(v)) die(`required argument missing or invalid: ${k}`);
  }
  if (!args.bootRef) die("required argument missing: --boot-evidence-ref (where the sanitized guest evidence lives)");
  if (!tsRe.test(args.ossVerifiedAt)) die("--oss-verified-at must be an exact UTC timestamp (YYYY-MM-DDTHH:MM:SSZ) from the OSS digest verification record");
  if (!tsRe.test(args.imageCreatedAt)) die("--image-created-at must be the provider primary-record image CreationTime (UTC, YYYY-MM-DDTHH:MM:SSZ)");
  if (!tsRe.test(args.instanceCreatedAt)) die("--instance-created-at must be the provider primary-record instance CreationTime (UTC, YYYY-MM-DDTHH:MM:SSZ)");
  if (!tsRe.test(args.guestValidatedAt)) die("--guest-validated-at must be the guest-clock UTC timestamp (YYYY-MM-DDTHH:MM:SSZ)");
  if (!/^\d+$/.test(args.ossBytes)) die("--oss-bytes must be a positive integer byte count");
  if (!sha256Re.test(args.ossSha256)) die("--oss-sha256 must be a 64-hex sha256");

  let manifestRaw;
  let m;
  let rev;
  try {
    manifestRaw = readFileSync(args.manifest, "utf8");
    m = JSON.parse(manifestRaw);
  } catch (err) {
    die(`cannot read build manifest: ${err.message}`);
  }
  try {
    rev = JSON.parse(readFileSync(args.revision, "utf8"));
  } catch (err) {
    die(`cannot read NodeImage revision JSON: ${err.message}`);
  }

  // 1. The input must be a valid PENDING build manifest.
  const buildErrors = collectManifestErrors(m, "build");
  if (buildErrors.length) buildErrors.forEach((e) => console.error(`seal: build manifest: ${e}`));
  if (buildErrors.length) die("build manifest failed build-mode validation");

  // 2. The revision must be structurally sane before cross-binding.
  if (typeof rev.revision_id !== "string" || !rev.revision_id || /\s/.test(rev.revision_id)) die("revision.revision_id invalid");
  if (rev.digest !== undefined && rev.digest !== null && !sha256Re.test(String(rev.digest))) die("revision.digest must be 64-hex sha256 or null");
  if (!Array.isArray(rev.images) || rev.images.length === 0) die("revision.images must be a non-empty array");
  for (const e of rev.images) {
    if (typeof e?.provider !== "string" || typeof e?.region !== "string" || typeof e?.image_id !== "string") die("revision.images entry malformed");
  }

  // 3. Cross-binding: revision <-> provider image <-> manifest bytes <-> candidate SHA.
  if (!rev.images.some((e) => e.provider === args.provider && e.region === args.region && e.image_id === args.providerImageId)) {
    die(`revision.images does not contain ${args.provider}/${args.region}/${args.providerImageId}`);
  }
  if (rev.digest !== m.output.sha256) {
    die(`revision.digest (${rev.digest}) does not equal manifest output.sha256 (${m.output.sha256})`);
  }
  if (typeof rev.build_source !== "string" || !rev.build_source.includes(m.source_repo_sha)) {
    die(`revision.build_source must cite the exact candidate source_repo_sha ${m.source_repo_sha}`);
  }
  if (typeof rev.created_at !== "string" || !tsRe.test(rev.created_at)) {
    die("revision.created_at must be an exact UTC timestamp (YYYY-MM-DDTHH:MM:SSZ)");
  }

  // 3b. OSS byte binding: the GET-verified object digest must BE the output
  // digest — the object is the byte-level bridge to the provider image.
  if (args.ossSha256 !== m.output.sha256) {
    die(`oss object sha256 (${args.ossSha256}) does not equal manifest output.sha256 (${m.output.sha256})`);
  }

  // 4. Seal — LAST, only after every bound record exists. The sealer stamps
  // the wall clock now and the strict chronology check below rejects a seal
  // that predates any record it binds.
  const buildManifestSha256 = createHash("sha256").update(manifestRaw, "utf8").digest("hex");
  const sealedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const sealed = {
    ...m,
    sealed_at: sealedAt,
    build_manifest_sha256: buildManifestSha256,
    provider_import: {
      status: "bound",
      provider: args.provider,
      region: args.region,
      provider_image_id: args.providerImageId,
      node_image_revision_id: rev.revision_id,
      instance_id: args.instanceId,
      image_created_at: args.imageCreatedAt,
      instance_created_at: args.instanceCreatedAt,
      oss: {
        bucket: args.ossBucket,
        object_key: args.ossKey,
        object_bytes: Number(args.ossBytes),
        object_sha256: args.ossSha256,
        verified_at: args.ossVerifiedAt,
      },
    },
    node_image_revision: rev,
    validation: { ...m.validation, boot_smoke_ref: args.bootRef, guest_validated_at: args.guestValidatedAt },
  };

  const chronoErrors = collectChronologyErrors(sealed, "bound");
  if (chronoErrors.length) {
    chronoErrors.forEach((e) => console.error(`seal: ${e}`));
    die("sealed manifest violates the primary-record chronology (not written)");
  }
  const errors = collectManifestErrors(sealed, "bound");
  if (errors.length) errors.forEach((e) => console.error(`sealed: ${e}`));
  if (errors.length) die("sealed manifest failed bound-mode validation (not written)");

  const outPath = args.out ?? `${args.manifest.replace(/\.json$/, "")}.sealed.json`;
  writeFileSync(outPath, JSON.stringify(sealed, null, 2) + "\n", "utf8");
  const sealedSha256 = createHash("sha256").update(JSON.stringify(sealed, null, 2) + "\n", "utf8").digest("hex");
  console.log(`seal: BOUND ${outPath}`);
  console.log(`seal: build_manifest_sha256=${buildManifestSha256}`);
  console.log(`seal: sealed_manifest_sha256=${sealedSha256}`);
  console.log(`seal: provider_image_id=${args.providerImageId} node_image_revision_id=${rev.revision_id} instance_id=${args.instanceId}`);
}
