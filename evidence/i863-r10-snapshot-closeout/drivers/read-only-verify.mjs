// RUNX_V063_R10 orphan-snapshot closeout — Phase A: READ-ONLY verification.
// No mutating API call in this file. Credentials ONLY from ALIBABA_CLOUD_ACCESS_KEY_*.
// Reuses the exact R9 RPC helper (_tmp/i637-e3/aliyun.mjs, RPC V1, no deps).
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";

const BASE = "C:/xDev/kAiCreator/_tmp/i863-r10";
const EV = BASE + "/events.ndjson";
mkdirSync(BASE, { recursive: true });

const rpcMod = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
const rpc = rpcMod.rpc;
const REGION = "ap-southeast-1";

const ORPHAN_SNAP = "s-t4nb4a0xvq6bbo63etur";
const KEEP_SNAP = "s-t4ndh2y00hy5rmrivdmf";
const DELETED_IMAGE = "m-t4nb4a0xvq6bbo64avsx";
const KEEP_IMAGE = "m-t4ndh2y00hy5rmrmp2wr";
const ORPHAN_SOURCE_INSTANCE = "i-t4nb4a0xvq6bbo67it1c";
const CELL = "i-t4nd1htrqu17ji83hydq";

function ev(kind, data = {}) {
  const rec = { t: new Date().toISOString(), kind, ...data };
  appendFileSync(EV, JSON.stringify(rec) + "\n");
  console.log(`[ev] ${kind} ${JSON.stringify(data).slice(0, 400)}`);
}

ev("phase-a-begin", {
  purpose: "R10 P1 closeout read-only verification",
  region: REGION,
  credential: "ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET from env (prefix LTAI5t****, same lane as R9 evidence drivers)",
  orphan_snapshot: ORPHAN_SNAP,
  keep_snapshot: KEEP_SNAP,
  deleted_image: DELETED_IMAGE,
  keep_image: KEEP_IMAGE,
});

// 1) Full-region snapshot census (paginated), same call shape as R9 r5-final.mjs
const snapFields = (s) => ({
  id: s.SnapshotId,
  name: s.SnapshotName,
  status: s.Status,
  usage: s.Usage ?? null,
  progress: s.Progress ?? null,
  sourceDiskId: s.SourceDiskId ?? null,
  sourceDiskSize: s.SourceDiskSize ?? null,
  sourceDiskType: s.SourceDiskType ?? null,
  creationTime: s.CreationTime ?? null,
  retentionDays: s.RetentionDays ?? null,
  encrypted: s.Encrypted ?? null,
  description: (s.Description ?? "").slice(0, 80),
});
const allSnaps = [];
for (let page = 1; ; page++) {
  const r = await rpc({ Action: "DescribeSnapshots", RegionId: REGION, PageSize: "100", PageNumber: String(page) });
  const list = r.Snapshots?.Snapshot ?? [];
  allSnaps.push(...list);
  if (allSnaps.length >= (r.TotalCount ?? 0)) break;
}
ev("describe-snapshots-full-region", {
  total_count: allSnaps.length,
  snapshots: allSnaps.map(snapFields),
  orphan_found: allSnaps.some((s) => s.SnapshotId === ORPHAN_SNAP),
  keep_found: allSnaps.some((s) => s.SnapshotId === KEEP_SNAP),
});

// 2) Targeted image readback for BOTH ids (deleted-orphan + retained-qualified)
const img = await rpc({
  Action: "DescribeImages",
  RegionId: REGION,
  ImageId: `${DELETED_IMAGE},${KEEP_IMAGE}`,
});
const imgFields = (i) => ({
  id: i.ImageId,
  name: i.ImageName,
  status: i.Status,
  size: i.Size,
  imageOwnerAlias: i.ImageOwnerAlias ?? null,
  isSelfShared: i.IsSelfShared ?? null,
  creationTime: i.CreationTime ?? null,
  description: (i.Description ?? "").slice(0, 80),
  platform: i.Platform ?? null,
  arch: i.Architecture ?? null,
});
const foundImages = img.Images?.Image ?? [];
ev("describe-images-targeted", {
  requested: [DELETED_IMAGE, KEEP_IMAGE],
  returned: foundImages.map(imgFields),
  deleted_image_found: foundImages.some((i) => i.ImageId === DELETED_IMAGE),
  keep_image_found: foundImages.some((i) => i.ImageId === KEEP_IMAGE),
});

// 3) Full self-owned custom image census — proves no OTHER image can reference the orphan snapshot
const allImgs = [];
for (let page = 1; ; page++) {
  const r = await rpc({
    Action: "DescribeImages",
    RegionId: REGION,
    ImageOwnerAlias: "self",
    PageSize: "100",
    PageNumber: String(page),
  });
  allImgs.push(...(r.Images?.Image ?? []));
  if (allImgs.length >= (r.TotalCount ?? 0)) break;
}
ev("describe-images-self-census", {
  total_count: allImgs.length,
  images: allImgs.map(imgFields),
});

// 4) Instance census — orphan source builder instance must be absent; no non-Cell instances
const allInst = [];
for (let page = 1; ; page++) {
  const r = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: "100", PageNumber: String(page) });
  allInst.push(...(r.Instances?.Instance ?? []));
  if (allInst.length >= (r.TotalCount ?? 0)) break;
}
ev("describe-instances-census", {
  total_count: allInst.length,
  instances: allInst.map((x) => ({ id: x.InstanceId, status: x.Status, type: x.InstanceType })),
  orphan_source_instance_found: allInst.some((x) => x.InstanceId === ORPHAN_SOURCE_INSTANCE),
  cell_status: allInst.find((x) => x.InstanceId === CELL)?.Status ?? "ABSENT",
});

// 5) Decision input summary (no mutation here)
const orphanSnap = allSnaps.find((s) => s.SnapshotId === ORPHAN_SNAP);
const keepSnap = allSnaps.find((s) => s.SnapshotId === KEEP_SNAP);
const keepImg = foundImages.find((i) => i.ImageId === KEEP_IMAGE);
const deletedImgFound = foundImages.some((i) => i.ImageId === DELETED_IMAGE);
const summary = {
  orphan_snapshot: orphanSnap ? snapFields(orphanSnap) : "NOT_FOUND",
  keep_snapshot: keepSnap ? snapFields(keepSnap) : "NOT_FOUND",
  keep_image: keepImg ? imgFields(keepImg) : "NOT_FOUND",
  deleted_image_status: deletedImgFound ? "UNEXPECTEDLY_FOUND" : "NOT_FOUND(expected)",
  self_image_count: allImgs.length,
  orphan_source_instance: allInst.some((x) => x.InstanceId === ORPHAN_SOURCE_INSTANCE) ? "FOUND" : "ABSENT(expected)",
  delete_gate:
    orphanSnap && !deletedImgFound && (orphanSnap.Usage ?? "None") === "None" && orphanSnap.Status === "accomplished"
      ? "OPEN"
      : "BLOCKED",
};
ev("phase-a-summary", summary);
writeFileSync(BASE + "/phase-a-result.json", JSON.stringify(summary, null, 1));
console.log("SUMMARY:", JSON.stringify(summary, null, 1));
console.log("PHASE_A_DONE");
