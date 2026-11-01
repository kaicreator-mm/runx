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
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const SIZE_TOLERANCE_GIB = 1;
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cmdCollect(rest) {
  const args = parseArgs(rest);
  if (!args.region || !args["image-id"] || !args.out) {
    die("usage: collect --region <r> --image-id <m-..> --out <dir> [--instance-id <i-..>] [--build-path importimage_qcow2|createimage_from_instance] [--requested-gib n]");
  }
  const buildPath = args["build-path"] ?? "importimage_qcow2";
  if (!BUILD_PATHS.includes(buildPath)) die(`--build-path must be one of ${BUILD_PATHS.join("|")}`);
  mkdirSync(args.out, { recursive: true });

  // image metadata (DescribeImages Size is already GiB)
  const imgResp = await rpc(args.region, { Action: "DescribeImages", RegionId: args.region, ImageId: args["image-id"] });
  const img = imgResp.Images?.Image?.[0];
  if (!img) die(`image ${args["image-id"]} not found`);
  const mappings = img.DiskDeviceMappings?.DiskDeviceMapping ?? [];
  const snapshotIds = mappings.map((m) => m.SnapshotId).filter(Boolean);
  const imageDoc = {
    image_id: img.ImageId,
    name: img.ImageName ?? null,
    size_gib: img.Size,
    status: img.Status,
    boot_mode: img.BootMode ?? null,
    creation_time: img.CreationTime ?? null,
    build_path: buildPath,
    requested_disk_gib: args["requested-gib"] ? Number(args["requested-gib"]) : null,
    disk_device_mappings: mappings.map((m) => ({ device: m.Device ?? null, size_gib: m.Size ?? null, snapshot_id: m.SnapshotId ?? null })),
  };
  writeFileSync(`${args.out}/image.json`, JSON.stringify(imageDoc, null, 2));

  // snapshot layer behind the image (DescribeSnapshots Size is BYTES → GiB)
  if (snapshotIds.length === 0) die("image has no SnapshotId in DiskDeviceMappings — snapshot layer cannot be collected");
  const snapResp = await rpc(args.region, { Action: "DescribeSnapshots", RegionId: args.region, SnapshotIds: JSON.stringify(snapshotIds) });
  const snap = snapResp.Snapshots?.Snapshot?.[0];
  if (!snap) die(`snapshot ${snapshotIds[0]} not found`);
  writeFileSync(`${args.out}/snapshot.json`, JSON.stringify({
    snapshot_id: snap.SnapshotId,
    size_bytes: snap.Size,
    size_gib: Math.ceil(snap.Size / 2 ** 30),
    creation_time: snap.CreationTime ?? null,
  }, null, 2));

  // source system disk layer (builder instance), when an instance is given
  if (args["instance-id"]) {
    const diskResp = await rpc(args.region, { Action: "DescribeDisks", RegionId: args.region, InstanceId: args["instance-id"], DiskType: "system" });
    const disk = diskResp.Disks?.Disk?.[0];
    if (!disk) die(`no system disk found for instance ${args["instance-id"]}`);
    writeFileSync(`${args.out}/disk.json`, JSON.stringify({
      instance_id: args["instance-id"],
      disk_gib: disk.Size,
      category: disk.Category ?? null,
    }, null, 2));
  }

  writeFileSync(`${args.out}/meta.json`, JSON.stringify({
    provider: "aliyun",
    region: args.region,
    collected_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    build_path: buildPath,
    note: "credentials never recorded; add guest-report.json via parse-df before attribute",
  }, null, 2));
  console.log(JSON.stringify({ ok: true, evidence_dir: args.out, snapshot_ids: snapshotIds, guest_report: "pending parse-df" }));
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
  if (!evidence.guest_root_disk) missing.push("guest_root_disk");
  if (!evidence.image_metadata) missing.push("image_metadata");
  if (!evidence.snapshot) missing.push("snapshot");
  const approx = (a, b) => Math.abs(a - b) <= SIZE_TOLERANCE_GIB;
  const out = {
    verdict: missing.length > 0 ? "insufficient_evidence" : "unexpected_expansion",
    observed_gib: evidence.image_metadata?.size_gib ?? null,
    expected_gib: null,
    snapshot_monthly_cost: evidence.snapshot && evidence.snapshot_unit_price_per_gib_month != null
      ? Math.round(evidence.snapshot.size_gib * evidence.snapshot_unit_price_per_gib_month * 1e4) / 1e4
      : null,
    missing_layers: missing,
    disk_floor_override: evidence.requested_system_disk_gib != null && evidence.image_metadata != null &&
      evidence.image_metadata.size_gib > evidence.requested_system_disk_gib + SIZE_TOLERANCE_GIB,
    explanation: "",
  };
  if (out.verdict === "insufficient_evidence") {
    out.explanation = `missing provider-level layers: ${missing.join(", ")} — no size attribution may be claimed`;
    return out;
  }
  const { guest_root_disk, image_metadata, snapshot, source_disk } = evidence;
  const parts = [
    `rootfs fs=${guest_root_disk.fs_size_gib}GiB used=${guest_root_disk.fs_used_gib}GiB`,
    `image=${image_metadata.size_gib}GiB (${image_metadata.build_path})`,
    `snapshot=${snapshot.size_gib}GiB`,
  ];
  if (out.disk_floor_override) {
    parts.push(`requested=${evidence.requested_system_disk_gib}GiB but provider returned ${image_metadata.size_gib}GiB`);
  }
  if (image_metadata.build_path === "importimage_qcow2") {
    out.expected_gib = image_metadata.requested_disk_gib ?? null;
    if (out.expected_gib != null && approx(image_metadata.size_gib, out.expected_gib)) {
      out.verdict = "consistent_small";
      out.explanation = `import path bound at ${out.expected_gib}GiB disk; used bytes (${guest_root_disk.fs_used_gib}GiB) do not expand the image — ${parts.join("; ")}`;
      return out;
    }
    out.explanation = `import path expected ~${out.expected_gib ?? "?"}GiB but provider reports ${image_metadata.size_gib}GiB — ${parts.join("; ")}`;
    return out;
  }
  out.expected_gib = source_disk?.disk_gib ?? guest_root_disk.fs_size_gib;
  if (approx(image_metadata.size_gib, out.expected_gib)) {
    out.verdict = "disk_size_bound";
    out.explanation = `snapshot equals the full source system disk (${out.expected_gib}GiB), not the ${guest_root_disk.fs_used_gib}GiB actually used — shrink the SOURCE disk or switch to the import path — ${parts.join("; ")}`;
    return out;
  }
  if (image_metadata.size_gib > out.expected_gib + SIZE_TOLERANCE_GIB) {
    out.verdict = "snapshot_full_disk";
    out.explanation = `image (${image_metadata.size_gib}GiB) exceeds even the observed source disk layer (${out.expected_gib}GiB) — provider expanded beyond every observed layer; rootfs content (${guest_root_disk.fs_used_gib}GiB used) is not the cause — ${parts.join("; ")}`;
    return out;
  }
  out.explanation = `image ${image_metadata.size_gib}GiB is below the expected ${out.expected_gib}GiB source disk — re-collect evidence — ${parts.join("; ")}`;
  return out;
}

function cmdAttribute(rest) {
  const args = parseArgs(rest);
  if (!args.evidence) die("usage: attribute --evidence <dir> [--unit-price-per-gib-month x]");
  const dir = args.evidence;
  for (const f of ["image.json", "snapshot.json", "guest-report.json"]) {
    if (!existsSync(`${dir}/${f}`)) die(`evidence incomplete: ${dir}/${f} missing — collect/parse-df first`, 2);
  }
  const evidence = {
    guest_root_disk: JSON.parse(readFileSync(`${dir}/guest-report.json`, "utf8")),
    image_metadata: JSON.parse(readFileSync(`${dir}/image.json`, "utf8")),
    snapshot: JSON.parse(readFileSync(`${dir}/snapshot.json`, "utf8")),
    source_disk: existsSync(`${dir}/disk.json`) ? JSON.parse(readFileSync(`${dir}/disk.json`, "utf8")) : null,
    requested_system_disk_gib: JSON.parse(readFileSync(`${dir}/image.json`, "utf8")).requested_disk_gib ?? null,
    snapshot_unit_price_per_gib_month: args["unit-price-per-gib-month"] ? Number(args["unit-price-per-gib-month"]) : null,
  };
  const result = attribute(evidence);
  writeFileSync(`${dir}/attribution.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  if (result.verdict === "insufficient_evidence") die("attribution fail-closed: evidence incomplete", 2);
}

/** Deterministic fixture gate — the exact #634 shape plus the A01 import shape. */
export function selftest() {
  const assert = (cond, msg) => {
    if (!cond) die(`selftest: ${msg}`);
  };
  const major = Number(process.versions.node.split(".")[0]);
  assert(major >= 24, `provenance driver must run on Node >= 24 (got ${process.versions.node})`);

  // fixture 1 — the exact #634 shape: createimage path, requested 5, guest fs
  // 2.9 (used 1.1), image 40, snapshot 40.
  const q634 = attribute({
    guest_root_disk: { fs_size_gib: 3, fs_used_gib: 1, reported_at: "2026-10-31T00:00:00Z", source: "fixture df -BG /" },
    image_metadata: { provider: "aliyun", region: "ap-southeast-1", image_id: "m-fixture634", size_gib: 40, boot_mode: "UEFI", creation_time: "2026-10-31T00:00:00Z", build_path: "createimage_from_instance", requested_disk_gib: null },
    snapshot: { snapshot_id: "s-fixture634", size_gib: 40, creation_time: "2026-10-31T00:00:00Z" },
    source_disk: { instance_id: "i-fixture634", disk_gib: 20, category: "cloud_essd_entry" },
    requested_system_disk_gib: 5,
    snapshot_unit_price_per_gib_month: 0.12,
  });
  assert(q634.verdict === "snapshot_full_disk", `#634 fixture must attribute bloat beyond the source disk (got ${q634.verdict})`);
  assert(q634.disk_floor_override === true, "requested 5 vs image 40 must flag disk_floor_override");
  assert(q634.snapshot_monthly_cost === 4.8, `40GiB @ 0.12 must cost 4.8/month (got ${q634.snapshot_monthly_cost})`);
  assert(/rootfs content \(1GiB used\) is not the cause/.test(q634.explanation), "attribution must state the rootfs is not the cause");

  // fixture 2 — the A01 import shape: 5GiB import floor, tiny used bytes.
  const imp = attribute({
    guest_root_disk: { fs_size_gib: 3, fs_used_gib: 1, reported_at: "2026-10-31T00:00:00Z", source: "fixture df -BG /" },
    image_metadata: { provider: "aliyun", region: "ap-southeast-1", image_id: "m-fixtureimp", size_gib: 5, boot_mode: "UEFI", creation_time: "2026-10-31T00:00:00Z", build_path: "importimage_qcow2", requested_disk_gib: 5 },
    snapshot: { snapshot_id: "s-fixtureimp", size_gib: 5, creation_time: "2026-10-31T00:00:00Z" },
    source_disk: null,
    requested_system_disk_gib: 5,
    snapshot_unit_price_per_gib_month: null,
  });
  assert(imp.verdict === "consistent_small", `import fixture must be consistent_small (got ${imp.verdict})`);
  assert(imp.snapshot_monthly_cost === null, "cost must stay null without a unit price");

  // fixture 3 — disk_floor_override: requested 5, provider returned 40.
  assert(imp.disk_floor_override === false, "import fixture must not flag floor override");
  const floor = attribute({
    guest_root_disk: { fs_size_gib: 3, fs_used_gib: 1, reported_at: "2026-10-31T00:00:00Z", source: "fixture" },
    image_metadata: { provider: "aliyun", region: "r", image_id: "m-floor", size_gib: 40, boot_mode: null, creation_time: "2026-10-31T00:00:00Z", build_path: "createimage_from_instance", requested_disk_gib: 5 },
    snapshot: { snapshot_id: "s-floor", size_gib: 40, creation_time: "2026-10-31T00:00:00Z" },
    source_disk: { instance_id: "i-floor", disk_gib: 40, category: "cloud_essd" },
    requested_system_disk_gib: 5,
    snapshot_unit_price_per_gib_month: null,
  });
  assert(floor.disk_floor_override === true, "requested 5 vs provider 40 must flag disk_floor_override");

  // fixture 4 — fail-closed: missing snapshot layer => insufficient_evidence.
  const partial = attribute({
    guest_root_disk: { fs_size_gib: 3, fs_used_gib: 1, reported_at: "2026-10-31T00:00:00Z", source: "fixture" },
    image_metadata: { provider: "aliyun", region: "r", image_id: "m-part", size_gib: 5, boot_mode: null, creation_time: "2026-10-31T00:00:00Z", build_path: "importimage_qcow2", requested_disk_gib: 5 },
    snapshot: null,
    source_disk: null,
    requested_system_disk_gib: null,
    snapshot_unit_price_per_gib_month: null,
  });
  assert(partial.verdict === "insufficient_evidence", "missing snapshot must yield insufficient_evidence");
  assert(partial.missing_layers.includes("snapshot"), "missing layer must be named");

  // fixture 5 — parse-df determinism (real df -BG / transcript shape).
  const dfText = [
    "Filesystem     1G-blocks  Used Available Use% Mounted on",
    "/dev/root             3G    2G     1G  38% /",
    "tmpfs                 1G    0G     1G   0% /tmp",
  ].join("\n");
  const parsed = parseDf(dfText);
  assert(parsed && parsed.fs_size_gib === 3 && parsed.fs_used_gib === 2, `parse-df must read the root line (got ${JSON.stringify(parsed)})`);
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
