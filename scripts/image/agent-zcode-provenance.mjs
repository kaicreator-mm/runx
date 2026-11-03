#!/usr/bin/env node
// agent-zcode-provenance.mjs — A01 provider-level image size provenance (#634).
//
// Resolves the #634 40GiB question with EVIDENCE, not guesswork: attribute the
// long-term image/snapshot size across the three independent layers
//
//   1. guest root disk  — df/lsblk truth from inside a running instance
//   2. image metadata   — DescribeImages Size (the registry/billed image size)
//   3. snapshot         — DescribeSnapshots size/cost behind that image
//
// and classify where expansion happens. The #634 mechanism this proves: an
// instance CreateImage snapshot covers the WHOLE source system disk (floored
// by the instance type), so a ~1.1 GiB rootfs became a 40 GiB image; the
// A01 import path bounds the snapshot to DiskImageSize=5 instead.
//
// Commands:
//   collect    — live Aliyun collection into an evidence dir (authorized E3
//                only; credentials from ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET,
//                never printed)
//   parse-df   — convert an in-guest `df -BG /` transcript into
//                guest-report.json (keeps the guest layer reproducible)
//   attribute  — OFFLINE classification from an evidence dir; exit 2 when a
//                layer is missing (fail-closed: no attribution claim without
//                all three layers)
//   selftest   — deterministic fixture gate (fake #634-shaped evidence, no
//                network, no cloud)
//
// Classification semantics mirror packages/cli/src/agent-image-recipe.ts
// (`classifyImageSizeDiscrepancy`) — keep both sides identical.
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const SIZE_TOLERANCE_GIB = 1;
const SNAPSHOT_DATA_TOLERANCE_GIB = 0.01;
const IMPORT_DISK_GIB = 5;
const BUILD_PATHS = ["importimage_qcow2", "createimage_from_instance"];

function die(msg, code = 1) {
  console.error(`agent-zcode-provenance: ${msg}`);
  process.exit(code);
}

function parseArgs(rest) {
  const out = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith("--")) die(`unexpected argument: ${rest[i]}`);
    out[rest[i].slice(2)] = rest[i + 1];
  }
  return out;
}

function enc(v) {
  return encodeURIComponent(String(v)).replace(/\+/g, "%20").replace(/\*/g, "%2A").replace(/%7E/g, "~");
}

/** Signed Aliyun RPC (same shape as scripts/image/aliyun-nodeimage-smoke.mjs). */
async function rpc(region, params) {
  if (!KEY_ID || !KEY_SECRET) die("ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET not set (authorized E3 only)");
  const q = {
    Format: "JSON",
    Version: "2014-05-26",
    AccessKeyId: KEY_ID,
    SignatureMethod: "HMAC-SHA1",
    SignatureVersion: "1.0",
    SignatureNonce: randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    ...params,
  };
  const sorted = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join("&");
  const signature = createHmac("sha1", `${KEY_SECRET}&`).update(`POST&%2F&${enc(sorted)}`).digest("base64");
  const resp = await fetch(`https://ecs.${region}.aliyuncs.com/`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `${sorted}&${enc("Signature")}=${enc(signature)}`,
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || json.Code) {
    die(`Describe ${params.Action} failed: HTTP ${resp.status} ${json.Code ?? ""} ${json.Message ?? ""}`);
  }
  return json;
}

function prepareEvidenceDirectory(path) {
  mkdirSync(path, { recursive: true });
  const entries = readdirSync(path);
  if (entries.length > 0) {
    throw new Error("evidence output directory must be empty to prevent stale cross-run evidence: " + path);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizeImageMetadata(img, expectedImageId, region, buildPath, requestedDiskGib) {
  const nonEmpty = (value) => typeof value === "string" && value.length > 0;
  if (!img || typeof img !== "object") throw new Error("DescribeImages returned an invalid image record");
  if (!nonEmpty(region)) throw new Error("DescribeImages collection requires a non-empty region");
  if (!nonEmpty(img.ImageId)) throw new Error("DescribeImages returned no ImageId");
  if (img.ImageId !== expectedImageId) throw new Error("DescribeImages returned an ImageId different from the requested image");
  if (!nonEmpty(img.CreationTime)) throw new Error("DescribeImages returned no CreationTime");
  const sizeGib = Number(img.Size);
  if (!(Number.isFinite(sizeGib) && sizeGib > 0)) throw new Error("DescribeImages returned an invalid image Size");

  const rawMappings = img.DiskDeviceMappings?.DiskDeviceMapping ?? [];
  if (!Array.isArray(rawMappings) || rawMappings.length === 0) {
    throw new Error("DescribeImages returned no DiskDeviceMappings; complete snapshot provenance is unavailable");
  }
  const diskMappings = rawMappings.map((mapping, index) => {
    const type = String(mapping?.Type ?? "").toLowerCase();
    const device = String(mapping?.Device ?? "");
    const mappingSizeGib = Number(mapping?.Size);
    const snapshotId = String(mapping?.SnapshotId ?? "");
    if (!["system", "data"].includes(type) || !device || !snapshotId ||
        !(Number.isFinite(mappingSizeGib) && mappingSizeGib > 0)) {
      throw new Error("invalid or incomplete DiskDeviceMapping at index " + index);
    }
    return { type, device, size_gib: mappingSizeGib, snapshot_id: snapshotId };
  });
  const snapshotIds = diskMappings.map((mapping) => mapping.snapshot_id);
  if (new Set(snapshotIds).size !== snapshotIds.length) {
    throw new Error("duplicate SnapshotId in DiskDeviceMappings; refusing ambiguous provenance");
  }
  const devices = diskMappings.map((mapping) => mapping.device);
  if (new Set(devices).size !== devices.length) {
    throw new Error("duplicate Device in DiskDeviceMappings; refusing ambiguous provenance");
  }

  return {
    provider: "aliyun",
    region,
    image_id: img.ImageId,
    name: img.ImageName ?? null,
    size_gib: sizeGib,
    status: img.Status ?? null,
    boot_mode: img.BootMode ?? null,
    creation_time: img.CreationTime,
    build_path: buildPath,
    requested_disk_gib: requestedDiskGib,
    disk_mappings: diskMappings,
  };
}

function normalizeSourceDisk(disk, expectedInstanceId, expectedRegion) {
  if (!disk || typeof disk !== "object") throw new Error("DescribeDisks returned an invalid system-disk record");
  const instanceId = typeof disk.InstanceId === "string" ? disk.InstanceId : "";
  const regionId = typeof disk.RegionId === "string" ? disk.RegionId : "";
  const type = String(disk.Type ?? "").toLowerCase();
  const diskGib = Number(disk.Size);
  const category = typeof disk.Category === "string" ? disk.Category : "";
  if (instanceId !== expectedInstanceId) {
    throw new Error("DescribeDisks system-disk InstanceId does not match the requested source instance");
  }
  if (regionId !== expectedRegion) {
    throw new Error("DescribeDisks system-disk RegionId does not match the requested region");
  }
  if (type !== "system") throw new Error("DescribeDisks returned a non-system disk for the source system-disk query");
  if (!(Number.isFinite(diskGib) && diskGib > 0) || !category) {
    throw new Error("DescribeDisks returned incomplete system-disk evidence");
  }
  return { instance_id: instanceId, disk_gib: diskGib, category };
}

async function cmdCollect(rest) {
  const args = parseArgs(rest);
  if (!args.region || !args["image-id"] || !args.out) {
    die("usage: collect --region <r> --image-id <m-..> --out <dir> [--instance-id <i-..>] [--build-path importimage_qcow2|createimage_from_instance] [--requested-gib n]");
  }
  const buildPath = args["build-path"] ?? "importimage_qcow2";
  if (!BUILD_PATHS.includes(buildPath)) die("invalid --build-path");
  if (buildPath === "createimage_from_instance" && !args["instance-id"]) {
    die("createimage_from_instance requires --instance-id so the actual source system disk can be read");
  }
  const requestedDiskGib = args["requested-gib"] == null ? null : Number(args["requested-gib"]);
  if (requestedDiskGib != null && !(Number.isFinite(requestedDiskGib) && requestedDiskGib > 0)) {
    die("--requested-gib must be a positive finite number");
  }
  try { prepareEvidenceDirectory(args.out); } catch (error) { die(error.message, 2); }

  // DescribeImages.Size and DiskDeviceMapping.Size are GiB. Size is the
  // system-disk snapshot size when data disks are present.
  const imgResp = await rpc(args.region, {
    Action: "DescribeImages",
    RegionId: args.region,
    ImageId: args["image-id"],
  });
  const img = imgResp.Images?.Image?.[0];
  if (!img) die("image " + args["image-id"] + " not found");
  const imageStatus = String(img.Status ?? "").toLowerCase();
  if (imageStatus !== "available") die("image is not available for attribution (status=" + imageStatus + ")");

  let imageDoc;
  try {
    imageDoc = normalizeImageMetadata(img, args["image-id"], args.region, buildPath, requestedDiskGib);
  } catch (error) {
    die(error.message, 2);
  }
  const diskMappings = imageDoc.disk_mappings;
  const snapshotIds = diskMappings.map((mapping) => mapping.snapshot_id);
  writeFileSync(args.out + "/image.json", JSON.stringify(imageDoc, null, 2));

  // DescribeSnapshots accepts up to 100 SnapshotIds per request and supports
  // NextToken. Preserve every mapping; never silently select Snapshot[0].
  const snapshotRows = [];
  for (let offset = 0; offset < snapshotIds.length; offset += 100) {
    const chunk = snapshotIds.slice(offset, offset + 100);
    let nextToken = null;
    let pageCount = 0;
    do {
      const params = {
        Action: "DescribeSnapshots",
        RegionId: args.region,
        SnapshotIds: JSON.stringify(chunk),
        MaxResults: 100,
      };
      if (nextToken) params.NextToken = nextToken;
      const snapResp = await rpc(args.region, params);
      const page = snapResp.Snapshots?.Snapshot ?? [];
      if (!Array.isArray(page)) die("DescribeSnapshots returned an invalid Snapshot collection");
      snapshotRows.push(...page);
      nextToken = snapResp.NextToken ?? null;
      pageCount += 1;
      if (pageCount > 10) die("DescribeSnapshots pagination exceeded the bounded 10-page guard");
    } while (nextToken);
  }

  const expectedIds = new Set(snapshotIds);
  const snapshotsById = new Map();
  for (const row of snapshotRows) {
    const id = String(row.SnapshotId ?? "");
    if (!id || !expectedIds.has(id)) die("DescribeSnapshots returned an unexpected or unidentified snapshot");
    if (snapshotsById.has(id)) die("DescribeSnapshots returned a duplicate snapshot ID: " + id);
    snapshotsById.set(id, row);
  }
  if (snapshotsById.size !== expectedIds.size) {
    const missing = snapshotIds.filter((id) => !snapshotsById.has(id));
    die("DescribeSnapshots did not return every mapped snapshot; missing=" + missing.join(","));
  }

  const snapshotDocs = diskMappings.map((mapping) => {
    const snap = snapshotsById.get(mapping.snapshot_id);
    const status = String(snap.Status ?? "").toLowerCase();
    const sourceDiskType = String(snap.SourceDiskType ?? "").toLowerCase();
    const sourceDiskGib = Number(snap.SourceDiskSize);
    const fullSnapshotSizeBytes = Number(snap.FullSnapshotSizeInBytes);
    if (status !== "accomplished") {
      die("snapshot " + mapping.snapshot_id + " is not accomplished (status=" + status + ")");
    }
    if (sourceDiskType !== mapping.type) {
      die("snapshot " + mapping.snapshot_id + " SourceDiskType does not match its image mapping");
    }
    if (!(Number.isFinite(sourceDiskGib) && sourceDiskGib > 0)) {
      die("snapshot " + mapping.snapshot_id + " has no valid SourceDiskSize (GiB)");
    }
    if (!(Number.isFinite(fullSnapshotSizeBytes) && fullSnapshotSizeBytes > 0)) {
      die("snapshot " + mapping.snapshot_id + " has no valid FullSnapshotSizeInBytes");
    }
    if (!snap.CreationTime) die("snapshot " + mapping.snapshot_id + " has no CreationTime");
    return {
      snapshot_id: mapping.snapshot_id,
      disk_type: mapping.type,
      device: mapping.device,
      source_disk_gib: sourceDiskGib,
      full_snapshot_size_bytes: fullSnapshotSizeBytes,
      status,
      creation_time: snap.CreationTime,
    };
  });
  writeFileSync(args.out + "/snapshots.json", JSON.stringify(snapshotDocs, null, 2));

  // Source system-disk evidence is mandatory for the CreateImage path. The
  // guest filesystem size is never used as a proxy for provider disk capacity.
  if (args["instance-id"]) {
    const diskResp = await rpc(args.region, {
      Action: "DescribeDisks",
      RegionId: args.region,
      InstanceId: args["instance-id"],
      DiskType: "system",
    });
    const disks = diskResp.Disks?.Disk;
    if (!Array.isArray(disks) || disks.length !== 1) {
      die("DescribeDisks must return exactly one system disk for instance " + args["instance-id"]);
    }
    let diskDoc;
    try {
      diskDoc = normalizeSourceDisk(disks[0], args["instance-id"], args.region);
    } catch (error) {
      die(error.message, 2);
    }
    writeFileSync(args.out + "/disk.json", JSON.stringify(diskDoc, null, 2));
  }

  writeFileSync(args.out + "/meta.json", JSON.stringify({
    provider: "aliyun",
    region: args.region,
    image_id: img.ImageId,
    snapshot_ids: snapshotIds,
    source_instance_id: args["instance-id"] ?? null,
    collected_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    build_path: buildPath,
    note: "credentials never recorded; add guest-report.json via parse-df before attribute",
  }, null, 2));
  console.log(JSON.stringify({
    ok: true,
    evidence_dir: args.out,
    snapshot_ids: snapshotIds,
    snapshots_collected: snapshotDocs.length,
    guest_report: "pending parse-df",
  }));
}

/** `df -BG /` transcript → guest-report.json (deterministic parse). */
export function parseDf(text) {
  const line = text.split("\n").map((l) => l.trim()).find((l) => /^\S+\s+\d+G\s+\d+G\s+\d+G\s+\d+%\s+\/$/.test(l));
  if (!line) return null;
  const [, size, used] = line.split(/\s+/);
  return { fs_size_gib: Number(size.replace(/G$/, "")), fs_used_gib: Number(used.replace(/G$/, "")) };
}

function cmdParseDf(rest) {
  const args = parseArgs(rest);
  if (!args.df || !args.out) die("usage: parse-df --df <df-BG-transcript.txt> --out <evidence-dir> [--reported-at iso] ");
  const parsed = parseDf(readFileSync(args.df, "utf8"));
  if (!parsed) die("no `df -BG /` data line found in the transcript");
  writeFileSync(`${args.out}/guest-report.json`, JSON.stringify({
    ...parsed,
    reported_at: args["reported-at"] ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    source: "in-guest df -BG / transcript",
  }, null, 2));
  console.log(JSON.stringify({ ok: true, ...parsed }));
}

/** Offline classification — semantics identical to classifyImageSizeDiscrepancy. */
export function attribute(evidence) {
  const missing = [];
  const guest = evidence?.guest_root_disk;
  const image = evidence?.image_metadata;
  const mappings = Array.isArray(image?.disk_mappings) ? image.disk_mappings : [];
  const snapshots = Array.isArray(evidence?.snapshots) ? evidence.snapshots : [];
  const nonEmpty = (value) => typeof value === "string" && value.length > 0;
  const positive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;
  const approx = (a, b) => Math.abs(a - b) <= SIZE_TOLERANCE_GIB;

  if (!guest) {
    missing.push("guest_root_disk");
  } else {
    if (!positive(guest.fs_size_gib)) missing.push("guest_root_disk.fs_size_gib");
    if (!(typeof guest.fs_used_gib === "number" && Number.isFinite(guest.fs_used_gib) &&
        guest.fs_used_gib >= 0 && guest.fs_used_gib <= guest.fs_size_gib)) {
      missing.push("guest_root_disk.fs_used_gib");
    }
    if (!nonEmpty(guest.reported_at)) missing.push("guest_root_disk.reported_at");
    if (!nonEmpty(guest.source)) missing.push("guest_root_disk.source");
  }

  if (!image) {
    missing.push("image_metadata");
  } else {
    for (const field of ["provider", "region", "image_id", "creation_time"]) {
      if (!nonEmpty(image[field])) missing.push("image_metadata." + field);
    }
    if (!positive(image.size_gib)) missing.push("image_metadata.size_gib");
    if (!BUILD_PATHS.includes(image.build_path)) missing.push("image_metadata.build_path");
    if (image.boot_mode != null && typeof image.boot_mode !== "string") {
      missing.push("image_metadata.boot_mode");
    }
    if (image.requested_disk_gib != null && !positive(image.requested_disk_gib)) {
      missing.push("image_metadata.requested_disk_gib");
    }
    if (!Array.isArray(image.disk_mappings) || image.disk_mappings.length === 0) {
      missing.push("image_metadata.disk_mappings");
    }
  }
  if (!Array.isArray(evidence?.snapshots) || snapshots.length === 0) {
    missing.push("snapshots");
  }

  if (image?.build_path === "createimage_from_instance" && evidence?.source_disk == null) {
    missing.push("source_disk");
  }
  if (evidence?.source_disk != null) {
    const disk = evidence.source_disk;
    if (!nonEmpty(disk.instance_id)) missing.push("source_disk.instance_id");
    if (!positive(disk.disk_gib)) missing.push("source_disk.disk_gib");
    if (!nonEmpty(disk.category)) missing.push("source_disk.category");
  }
  if (evidence?.requested_system_disk_gib != null && !positive(evidence.requested_system_disk_gib)) {
    missing.push("requested_system_disk_gib");
  }
  if (evidence?.snapshot_unit_price_per_gib_month != null &&
      !positive(evidence.snapshot_unit_price_per_gib_month)) {
    missing.push("snapshot_unit_price_per_gib_month");
  }

  const out = {
    verdict: missing.length > 0 ? "insufficient_evidence" : "unexpected_expansion",
    observed_gib: image?.size_gib ?? null,
    expected_gib: null,
    snapshot_monthly_cost: null,
    missing_layers: [...new Set(missing)],
    disk_floor_override: evidence?.requested_system_disk_gib != null && image != null &&
      typeof image.size_gib === "number" &&
      image.size_gib > evidence.requested_system_disk_gib + SIZE_TOLERANCE_GIB,
    explanation: "",
  };
  if (out.missing_layers.length > 0) {
    out.explanation = "missing or invalid provider evidence: " + out.missing_layers.join(", ") +
      " — no size attribution may be claimed";
    return out;
  }

  const mappingErrors = [];
  mappings.forEach((mapping, index) => {
    if (!mapping || !["system", "data"].includes(mapping.type) ||
        !nonEmpty(mapping.device) || !positive(mapping.size_gib) || !nonEmpty(mapping.snapshot_id)) {
      mappingErrors.push("image_metadata.disk_mappings." + index);
    }
  });
  const snapshotErrors = [];
  snapshots.forEach((snapshot, index) => {
    if (!snapshot || !nonEmpty(snapshot.snapshot_id) ||
        !["system", "data"].includes(snapshot.disk_type) ||
        !nonEmpty(snapshot.device) || !positive(snapshot.source_disk_gib) ||
        !Number.isSafeInteger(snapshot.full_snapshot_size_bytes) ||
        !positive(snapshot.full_snapshot_size_bytes) ||
        snapshot.status !== "accomplished" || !nonEmpty(snapshot.creation_time)) {
      snapshotErrors.push("snapshots." + index);
    }
  });
  if (mappingErrors.length > 0 || snapshotErrors.length > 0) {
    out.verdict = "insufficient_evidence";
    out.missing_layers.push(...mappingErrors, ...snapshotErrors);
    out.explanation = "disk mapping or snapshot evidence is malformed — no size attribution may be claimed";
    return out;
  }

  const mappingIds = mappings.map((mapping) => mapping.snapshot_id);
  const snapshotIds = snapshots.map((snapshot) => snapshot.snapshot_id);
  const mappingIdSet = new Set(mappingIds);
  const snapshotIdSet = new Set(snapshotIds);
  const snapshotsById = new Map(snapshots.map((snapshot) => [snapshot.snapshot_id, snapshot]));
  const completeMapping =
    mappingIdSet.size === mappingIds.length &&
    snapshotIdSet.size === snapshotIds.length &&
    mappingIds.length === snapshotIds.length &&
    mappingIds.every((id) => snapshotIdSet.has(id)) &&
    mappings.every((mapping) => {
      const snapshot = snapshotsById.get(mapping.snapshot_id);
      return snapshot && snapshot.disk_type === mapping.type &&
        snapshot.device === mapping.device &&
        approx(snapshot.source_disk_gib, mapping.size_gib);
    });
  if (!completeMapping) {
    out.verdict = "insufficient_evidence";
    out.missing_layers.push("complete_snapshot_mapping");
    out.explanation = "DescribeImages disk mappings and DescribeSnapshots evidence are not a complete one-to-one match";
    return out;
  }

  const systemMappings = mappings.filter((mapping) => mapping.type === "system");
  const dataMappings = mappings.filter((mapping) => mapping.type === "data");
  if (systemMappings.length !== 1 || dataMappings.length !== 0 || mappings.length !== 1) {
    out.explanation = "A01 accepts exactly one system-disk mapping and no data-disk mappings; observed " +
      mappings.length + " mapping(s), system=" + systemMappings.length + ", data=" + dataMappings.length;
    return out;
  }

  const systemMapping = systemMappings[0];
  const systemSnapshot = snapshotsById.get(systemMapping.snapshot_id);
  if (!systemSnapshot) {
    out.verdict = "insufficient_evidence";
    out.missing_layers.push("system_snapshot");
    out.explanation = "system snapshot evidence is missing";
    return out;
  }
  const snapshotBytes = snapshots.reduce((total, snapshot) => total + snapshot.full_snapshot_size_bytes, 0);
  if (!Number.isSafeInteger(snapshotBytes) || snapshotBytes <= 0) {
    out.verdict = "insufficient_evidence";
    out.missing_layers.push("snapshot_full_size_bytes_total");
    out.explanation = "aggregate FullSnapshotSizeInBytes is outside the safe integer range — no size attribution may be claimed";
    return out;
  }
  const snapshotFullSizeGib = snapshotBytes / 2 ** 30;
  out.snapshot_monthly_cost = evidence.snapshot_unit_price_per_gib_month != null
    ? Math.round(snapshotFullSizeGib * evidence.snapshot_unit_price_per_gib_month * 1e4) / 1e4
    : null;
  const parts = [
    "rootfs fs=" + guest.fs_size_gib + "GiB used=" + guest.fs_used_gib + "GiB",
    "image=" + image.size_gib + "GiB (" + image.build_path + ")",
    "system-disk=" + systemSnapshot.source_disk_gib + "GiB",
    "full-snapshot-data=" + snapshotFullSizeGib.toFixed(4) + "GiB",
  ];
  if (out.disk_floor_override) {
    parts.push("requested=" + evidence.requested_system_disk_gib + "GiB but provider returned " + image.size_gib + "GiB");
  }

  if (image.build_path === "importimage_qcow2") {
    out.expected_gib = image.requested_disk_gib ?? null;
    if (out.expected_gib == null) {
      out.explanation = "import path is missing requested_disk_gib — " + parts.join("; ");
      return out;
    }
    const requested = out.expected_gib;
    if (!approx(image.size_gib, requested) ||
        !approx(systemMapping.size_gib, requested) ||
        !approx(systemSnapshot.source_disk_gib, requested)) {
      out.explanation = "import path image, mapping and source-disk sizes must all match requested " +
        requested + "GiB — " + parts.join("; ");
      return out;
    }
    if (snapshotFullSizeGib > requested + SNAPSHOT_DATA_TOLERANCE_GIB) {
      out.explanation = "full snapshot data size exceeds the requested import disk bound — " + parts.join("; ");
      return out;
    }
    out.verdict = "consistent_small";
    out.explanation = "import path is bounded at " + requested +
      "GiB; image metadata and the complete system snapshot mapping agree, and full snapshot data remains within the bound — " +
      parts.join("; ");
    return out;
  }

  if (image.build_path !== "createimage_from_instance") {
    out.verdict = "insufficient_evidence";
    out.missing_layers.push("known_build_path");
    out.explanation = "unknown image build path";
    return out;
  }
  out.expected_gib = evidence.source_disk.disk_gib;
  if (approx(image.size_gib, out.expected_gib) && approx(systemSnapshot.source_disk_gib, out.expected_gib)) {
    if (snapshotFullSizeGib > out.expected_gib + SNAPSHOT_DATA_TOLERANCE_GIB) {
      out.verdict = "snapshot_full_disk";
      out.explanation = "full snapshot data exceeds observed source system-disk capacity — " + parts.join("; ");
      return out;
    }
    out.verdict = "disk_size_bound";
    out.explanation = "snapshot/image size is bound to the full source system disk (" + out.expected_gib +
      "GiB), not the " + guest.fs_used_gib + "GiB actually used — switch to import path or shrink source disk — " +
      parts.join("; ");
    return out;
  }
  if (image.size_gib > out.expected_gib + SIZE_TOLERANCE_GIB ||
      systemSnapshot.source_disk_gib > out.expected_gib + SIZE_TOLERANCE_GIB ||
      snapshotFullSizeGib > out.expected_gib + SIZE_TOLERANCE_GIB) {
    out.verdict = "snapshot_full_disk";
    out.explanation = "image or snapshot exceeds observed source system-disk capacity — rootfs used bytes are not a sufficient attribution — " +
      parts.join("; ");
    return out;
  }
  out.explanation = "image and source-disk evidence disagree; re-collect provider evidence — " + parts.join("; ");
  return out;
}

function validateEvidenceEnvelope(meta, image, snapshots, sourceDisk) {
  const errors = [];
  const nonEmpty = (value) => typeof value === "string" && value.length > 0;
  if (!meta || meta.provider !== "aliyun") errors.push("meta.provider");
  if (!image || image.provider !== "aliyun") errors.push("image.provider");
  if (!image || String(image.status ?? "").toLowerCase() !== "available") errors.push("image.status");
  if (!meta || !nonEmpty(meta.region)) errors.push("meta.region");
  if (!image || !nonEmpty(image.region)) errors.push("image.region");
  if (meta?.region && image?.region && meta.region !== image.region) errors.push("meta.region/image.region");
  if (!meta || !nonEmpty(meta.image_id)) errors.push("meta.image_id");
  if (!image || !nonEmpty(image.image_id)) errors.push("image.image_id");
  if (meta?.image_id && image?.image_id && meta.image_id !== image.image_id) errors.push("meta.image_id/image.image_id");
  if (!meta || !image || !nonEmpty(meta.build_path) || meta.build_path !== image.build_path) errors.push("meta.build_path");
  if (!meta || !nonEmpty(meta.collected_at)) errors.push("meta.collected_at");

  const mappingIds = Array.isArray(image?.disk_mappings)
    ? image.disk_mappings.map((mapping) => mapping?.snapshot_id)
    : [];
  const snapshotIds = Array.isArray(snapshots)
    ? snapshots.map((snapshot) => snapshot?.snapshot_id)
    : [];
  const pinnedIds = Array.isArray(meta?.snapshot_ids) ? meta.snapshot_ids : [];
  const sameIds = (left, right) =>
    left.length === right.length && left.every((id, index) => nonEmpty(id) && id === right[index]);
  if (!sameIds(mappingIds, pinnedIds) || !sameIds(mappingIds, snapshotIds)) {
    errors.push("meta.snapshot_ids");
  }

  if (meta?.source_instance_id == null) {
    if (sourceDisk != null) errors.push("meta.source_instance_id");
    if (image?.build_path === "createimage_from_instance") errors.push("meta.source_instance_id");
  } else if (!nonEmpty(meta.source_instance_id) || !sourceDisk ||
      sourceDisk.instance_id !== meta.source_instance_id) {
    errors.push("source_disk.instance_id");
  }
  return [...new Set(errors)];
}

function cmdAttribute(rest) {
  const args = parseArgs(rest);
  if (!args.evidence) die("usage: attribute --evidence <dir> [--unit-price-per-gib-month x]");
  const dir = args.evidence;
  for (const file of ["meta.json", "image.json", "snapshots.json", "guest-report.json"]) {
    if (!existsSync(dir + "/" + file)) die("evidence incomplete: " + dir + "/" + file + " missing — collect/parse-df first", 2);
  }
  const meta = JSON.parse(readFileSync(dir + "/meta.json", "utf8"));
  const image = JSON.parse(readFileSync(dir + "/image.json", "utf8"));
  const snapshots = JSON.parse(readFileSync(dir + "/snapshots.json", "utf8"));
  const sourceDisk = existsSync(dir + "/disk.json") ? JSON.parse(readFileSync(dir + "/disk.json", "utf8")) : null;
  const envelopeErrors = validateEvidenceEnvelope(meta, image, snapshots, sourceDisk);
  if (envelopeErrors.length > 0) {
    die("evidence files do not belong to one complete collection: " + envelopeErrors.join(", "), 2);
  }
  const unitPrice = args["unit-price-per-gib-month"] == null
    ? null
    : Number(args["unit-price-per-gib-month"]);
  if (unitPrice != null && !(Number.isFinite(unitPrice) && unitPrice > 0)) {
    die("--unit-price-per-gib-month must be a positive finite number");
  }
  const evidence = {
    guest_root_disk: JSON.parse(readFileSync(dir + "/guest-report.json", "utf8")),
    image_metadata: image,
    snapshots,
    source_disk: sourceDisk,
    requested_system_disk_gib: image.requested_disk_gib ?? null,
    snapshot_unit_price_per_gib_month: unitPrice,
  };
  const result = attribute(evidence);
  writeFileSync(dir + "/attribution.json", JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  if (result.verdict === "insufficient_evidence") die("attribution fail-closed: evidence incomplete", 2);
}

/** Deterministic fixture gate — the exact #634 shape plus the A01 import shape. */
export function selftest() {
  const assert = (cond, msg) => {
    if (!cond) die("selftest: " + msg);
  };
  const major = Number(process.versions.node.split(".")[0]);
  assert(major >= 24, "provenance driver must run on Node >= 24 (got " + process.versions.node + ")");

  const stamp = "2026-10-31T00:00:00Z";
  const guest = { fs_size_gib: 3, fs_used_gib: 1, reported_at: stamp, source: "fixture df -BG /" };
  const systemMapping = (id, size) => ({
    type: "system", device: "/dev/xvda", size_gib: size, snapshot_id: id,
  });
  const systemSnapshot = (id, sourceSize, fullBytes) => ({
    snapshot_id: id,
    disk_type: "system",
    device: "/dev/xvda",
    source_disk_gib: sourceSize,
    full_snapshot_size_bytes: fullBytes,
    status: "accomplished",
    creation_time: stamp,
  });
  const image = (id, size, path, requested, mapping) => ({
    provider: "aliyun",
    region: "ap-southeast-1",
    image_id: id,
    size_gib: size,
    status: "Available",
    boot_mode: "UEFI",
    creation_time: stamp,
    build_path: path,
    requested_disk_gib: requested,
    disk_mappings: [mapping],
  });

  // #634: image and snapshot are bound to 40GiB, although the requested
  // builder size was 5GiB and the observed source system disk was 20GiB.
  const q634 = attribute({
    guest_root_disk: guest,
    image_metadata: image("m-fixture634", 40, "createimage_from_instance", null, systemMapping("s-fixture634", 40)),
    snapshots: [systemSnapshot("s-fixture634", 40, 40 * 2 ** 30)],
    source_disk: { instance_id: "i-fixture634", disk_gib: 20, category: "cloud_essd_entry" },
    requested_system_disk_gib: 5,
    snapshot_unit_price_per_gib_month: 0.12,
  });
  assert(q634.verdict === "snapshot_full_disk", "#634 fixture must attribute bloat beyond the source disk (got " + q634.verdict + ")");
  assert(q634.disk_floor_override === true, "requested 5 vs image 40 must flag disk_floor_override");
  assert(q634.snapshot_monthly_cost === 4.8, "40GiB @ 0.12 must cost 4.8/month (got " + q634.snapshot_monthly_cost + ")");
  assert(/rootfs used bytes are not a sufficient attribution/.test(q634.explanation), "#634 attribution must reject rootfs-only inference");

  // Valid import: image, mapping and snapshot source-disk size all agree at 5GiB.
  const importEvidence = {
    guest_root_disk: guest,
    image_metadata: image("m-fixtureimp", 5, "importimage_qcow2", 5, systemMapping("s-fixtureimp", 5)),
    snapshots: [systemSnapshot("s-fixtureimp", 5, 1 * 2 ** 30)],
    source_disk: null,
    requested_system_disk_gib: 5,
    snapshot_unit_price_per_gib_month: null,
  };
  const imp = attribute(importEvidence);
  assert(imp.verdict === "consistent_small", "valid import fixture must be consistent_small (got " + imp.verdict + ")");
  assert(imp.snapshot_monthly_cost === null, "cost must stay null without a unit price");

  // JS parity with the TypeScript Zod evidence contract: required identity,
  // guest provenance, exact snapshot status and full source-disk shape.
  const badGuestMetadata = attribute({
    ...importEvidence, guest_root_disk: { ...guest, source: "" },
  });
  assert(badGuestMetadata.verdict === "insufficient_evidence" &&
    badGuestMetadata.missing_layers.includes("guest_root_disk.source"),
    "guest provenance source must be required just like the TypeScript schema");
  const badImageIdentity = attribute({
    ...importEvidence, image_metadata: { ...importEvidence.image_metadata, provider: "" },
  });
  assert(badImageIdentity.verdict === "insufficient_evidence" &&
    badImageIdentity.missing_layers.includes("image_metadata.provider"),
    "provider identity must be required just like the TypeScript schema");
  const badSnapshotStatus = attribute({
    ...importEvidence, snapshots: [{ ...importEvidence.snapshots[0], status: "Accomplished" }],
  });
  assert(badSnapshotStatus.verdict === "insufficient_evidence",
    "snapshot status must match the TypeScript literal exactly");
  const badSourceDiskShape = attribute({
    ...importEvidence,
    image_metadata: image("m-bad-source", 20, "createimage_from_instance", null, systemMapping("s-bad-source", 20)),
    snapshots: [systemSnapshot("s-bad-source", 20, 2 * 2 ** 30)],
    source_disk: { disk_gib: 20, category: "cloud_essd_entry" },
  });
  assert(badSourceDiskShape.verdict === "insufficient_evidence" &&
    badSourceDiskShape.missing_layers.includes("source_disk.instance_id"),
    "CreateImage source disk must carry the instance identity");
  const validSourceDisk = normalizeSourceDisk({
    InstanceId: "i-fixture-source",
    RegionId: "ap-southeast-1",
    Type: "System",
    Size: 20,
    Category: "cloud_essd_entry",
  }, "i-fixture-source", "ap-southeast-1");
  assert(validSourceDisk.disk_gib === 20 && validSourceDisk.instance_id === "i-fixture-source",
    "source disk projection must preserve the provider's exact instance identity");
  let wrongSourceDiskRejected = false;
  try {
    normalizeSourceDisk({
      InstanceId: "i-other", RegionId: "ap-southeast-1", Type: "System",
      Size: 20, Category: "cloud_essd_entry",
    }, "i-fixture-source", "ap-southeast-1");
  } catch {
    wrongSourceDiskRejected = true;
  }
  assert(wrongSourceDiskRejected, "source disk from another instance must be rejected");

  const createMeta = {
    provider: "aliyun",
    region: "ap-southeast-1",
    image_id: "m-wrong-source",
    snapshot_ids: ["s-wrong-source"],
    source_instance_id: "i-fixture-source",
    collected_at: stamp,
    build_path: "createimage_from_instance",
  };
  const createImage = image("m-wrong-source", 20, "createimage_from_instance", null,
    systemMapping("s-wrong-source", 20));
  const createSnapshot = [systemSnapshot("s-wrong-source", 20, 2 * 2 ** 30)];
  assert(validateEvidenceEnvelope(createMeta, createImage, createSnapshot, {
    instance_id: "i-other", disk_gib: 20, category: "cloud_essd_entry",
  }).includes("source_disk.instance_id"),
  "evidence from a different source instance must be rejected before attribution");

  const validMeta = {
    provider: "aliyun", region: "ap-southeast-1", image_id: "m-fixtureimp",
    snapshot_ids: ["s-fixtureimp"], source_instance_id: null,
    collected_at: stamp, build_path: "importimage_qcow2",
  };
  assert(validateEvidenceEnvelope(validMeta, importEvidence.image_metadata, importEvidence.snapshots, null).length === 0,
    "a complete single-collection evidence envelope must pass");

  const collectedImage = normalizeImageMetadata({
    ImageId: "m-fixtureimp",
    ImageName: "fixture",
    Size: 5,
    Status: "Available",
    BootMode: "UEFI",
    CreationTime: stamp,
    DiskDeviceMappings: { DiskDeviceMapping: [{
      Type: "System", Device: "/dev/xvda", Size: 5, SnapshotId: "s-fixtureimp",
    }] },
  }, "m-fixtureimp", "ap-southeast-1", "importimage_qcow2", 5);
  assert(collectedImage.region === validMeta.region,
    "real collector image projection must include the required provider region");
  let wrongImageIdRejected = false;
  try {
    normalizeImageMetadata({
      ImageId: "m-other", Size: 5, CreationTime: stamp,
      DiskDeviceMappings: { DiskDeviceMapping: [{
        Type: "System", Device: "/dev/xvda", Size: 5, SnapshotId: "s-fixtureimp",
      }] },
    }, "m-fixtureimp", "ap-southeast-1", "importimage_qcow2", 5);
  } catch {
    wrongImageIdRejected = true;
  }
  assert(wrongImageIdRejected, "collector must reject a provider image ID different from the requested ID");
  assert(validateEvidenceEnvelope(validMeta, collectedImage, importEvidence.snapshots, null).length === 0,
    "the actual collector image projection must satisfy the evidence envelope");
  assert(validateEvidenceEnvelope(validMeta, { ...collectedImage, status: "Creating" },
    importEvidence.snapshots, null).includes("image.status"),
    "non-available image status must fail evidence-envelope validation");
  assert(validateEvidenceEnvelope(validMeta, { ...collectedImage, region: undefined },
    importEvidence.snapshots, null).includes("image.region"),
    "missing image region must fail evidence-envelope validation");

  const invalidLargeImage = attribute({
    ...importEvidence,
    image_metadata: image("m-invalid-large", 40, "importimage_qcow2", 5,
      systemMapping("s-invalid-large", 5)),
    snapshots: [],
    requested_system_disk_gib: 5,
  });
  assert(invalidLargeImage.verdict === "insufficient_evidence" &&
    invalidLargeImage.disk_floor_override === true,
    "disk-floor override must remain observable even when the snapshot evidence is incomplete");

  let missingImageCreationTimeRejected = false;
  try {
    normalizeImageMetadata({
      ImageId: "m-fixtureimp", Size: 5,
      DiskDeviceMappings: { DiskDeviceMapping: [{
        Type: "System", Device: "/dev/xvda", Size: 5, SnapshotId: "s-fixtureimp",
      }] },
    }, "m-fixtureimp", "ap-southeast-1", "importimage_qcow2", 5);
  } catch {
    missingImageCreationTimeRejected = true;
  }
  assert(missingImageCreationTimeRejected,
    "collector must reject image metadata missing required CreationTime");
  assert(validateEvidenceEnvelope({ ...validMeta, image_id: "m-stale" },
    importEvidence.image_metadata, importEvidence.snapshots, null).includes("meta.image_id/image.image_id"),
    "evidence files from different images must not be combined");

  const tempEvidenceRoot = mkdtempSync(join(tmpdir(), "a01-evidence-selftest-"));
  try {
    const emptyDir = join(tempEvidenceRoot, "empty");
    prepareEvidenceDirectory(emptyDir);
    assert(readdirSync(emptyDir).length === 0, "fresh evidence output directory must be empty");
    const staleDir = join(tempEvidenceRoot, "stale");
    mkdirSync(staleDir);
    writeFileSync(join(staleDir, "snapshots.json"), "[]");
    let staleRefused = false;
    try { prepareEvidenceDirectory(staleDir); } catch { staleRefused = true; }
    assert(staleRefused, "collector must refuse to reuse a directory containing stale evidence");
  } finally {
    rmSync(tempEvidenceRoot, { recursive: true, force: true });
  }

  // P1 regression: image=5/requested=5 cannot pass when full snapshot data=40GiB.
  const oversizedSnapshot = attribute({
    guest_root_disk: guest,
    image_metadata: image("m-oversized", 5, "importimage_qcow2", 5, systemMapping("s-oversized", 5)),
    snapshots: [systemSnapshot("s-oversized", 5, 40 * 2 ** 30)],
    source_disk: null,
    requested_system_disk_gib: 5,
    snapshot_unit_price_per_gib_month: null,
  });
  assert(oversizedSnapshot.verdict !== "consistent_small", "image=5/requested=5/snapshot-data=40 must never pass");
  assert(oversizedSnapshot.verdict === "unexpected_expansion", "oversized snapshot must be classified as unexpected expansion");

  // Missing source disk for CreateImage cannot fall back to guest filesystem size.
  const missingSourceDisk = attribute({
    guest_root_disk: guest,
    image_metadata: image("m-no-disk", 20, "createimage_from_instance", null, systemMapping("s-no-disk", 20)),
    snapshots: [systemSnapshot("s-no-disk", 20, 2 * 2 ** 30)],
    source_disk: null,
    requested_system_disk_gib: 5,
    snapshot_unit_price_per_gib_month: null,
  });
  assert(missingSourceDisk.verdict === "insufficient_evidence", "CreateImage without source disk must fail closed");
  assert(missingSourceDisk.missing_layers.includes("source_disk"), "missing source disk must be named");

  // Missing snapshot or a partial mapping is fail-closed.
  const partial = attribute({
    guest_root_disk: guest,
    image_metadata: image("m-part", 5, "importimage_qcow2", 5, systemMapping("s-part", 5)),
    snapshots: [],
    source_disk: null,
    requested_system_disk_gib: null,
    snapshot_unit_price_per_gib_month: null,
  });
  assert(partial.verdict === "insufficient_evidence", "missing snapshots must yield insufficient_evidence");
  assert(partial.missing_layers.includes("snapshots"), "missing snapshot layer must be named");

  // Extra data-disk mapping is preserved but is outside the one-system-disk A01 recipe.
  const extraMapping = attribute({
    guest_root_disk: guest,
    image_metadata: {
      ...image("m-extra", 5, "importimage_qcow2", 5, systemMapping("s-extra-system", 5)),
      disk_mappings: [
        systemMapping("s-extra-system", 5),
        { type: "data", device: "/dev/xvdb", size_gib: 1, snapshot_id: "s-extra-data" },
      ],
    },
    snapshots: [
      systemSnapshot("s-extra-system", 5, 1 * 2 ** 30),
      {
        snapshot_id: "s-extra-data",
        disk_type: "data",
        device: "/dev/xvdb",
        source_disk_gib: 1,
        full_snapshot_size_bytes: 1,
        status: "accomplished",
        creation_time: stamp,
      },
    ],
    source_disk: null,
    requested_system_disk_gib: 5,
    snapshot_unit_price_per_gib_month: null,
  });
  assert(extraMapping.verdict !== "consistent_small", "extra disk mapping must not pass the single-system-disk recipe");

  // df parser determinism.
  const dfText = [
    "Filesystem     1G-blocks  Used Available Use% Mounted on",
    "/dev/root             3G    2G     1G  38% /",
    "tmpfs                 1G    0G     1G   0% /tmp",
  ].join("\n");
  const parsed = parseDf(dfText);
  assert(parsed && parsed.fs_size_gib === 3 && parsed.fs_used_gib === 2, "parse-df must read the root line");
  assert(parseDf("no data here") === null, "parse-df must fail on unrelated text");
  console.log("A01 provenance selftest: PASS (Node " + process.versions.node + ")");
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "collect") await cmdCollect(rest);
  else if (cmd === "parse-df") cmdParseDf(rest);
  else if (cmd === "attribute") cmdAttribute(rest);
  else if (cmd === "selftest") selftest();
  else die("unknown command — collect | parse-df | attribute | selftest");
}

main().catch((e) => die(e?.stack ?? String(e)));
