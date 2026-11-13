// RUNX_V063_R10 orphan-snapshot closeout — Phase B: gated single-snapshot deletion.
// Deletes ONLY s-t4nb4a0xvq6bbo63etur after a FRESH read-only gate re-check.
// Never touches m-t4ndh2y00hy5rmrmp2wr / s-t4ndh2y00hy5rmrivdmf (verified intact before AND after).
// DeleteSnapshot takes no Force parameter; none is passed.
import { appendFileSync, writeFileSync } from "node:fs";

const BASE = "C:/xDev/kAiCreator/_tmp/i863-r10";
const EV = BASE + "/events.ndjson";

const rpcMod = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
const rpc = rpcMod.rpc;
const sleep = rpcMod.sleep;
const REGION = "ap-southeast-1";

const ORPHAN_SNAP = "s-t4nb4a0xvq6bbo63etur";
const KEEP_SNAP = "s-t4ndh2y00hy5rmrivdmf";
const DELETED_IMAGE = "m-t4nb4a0xvq6bbo64avsx";
const KEEP_IMAGE = "m-t4ndh2y00hy5rmrmp2wr";

function ev(kind, data = {}) {
  const rec = { t: new Date().toISOString(), kind, ...data };
  appendFileSync(EV, JSON.stringify(rec) + "\n");
  console.log(`[ev] ${kind} ${JSON.stringify(data).slice(0, 400)}`);
}

async function listSnapshots() {
  const all = [];
  for (let page = 1; ; page++) {
    const r = await rpc({ Action: "DescribeSnapshots", RegionId: REGION, PageSize: "100", PageNumber: String(page) });
    all.push(...(r.Snapshots?.Snapshot ?? []));
    if (all.length >= (r.TotalCount ?? 0)) break;
  }
  return all;
}
async function targetedImages() {
  const r = await rpc({ Action: "DescribeImages", RegionId: REGION, ImageId: `${DELETED_IMAGE},${KEEP_IMAGE}` });
  return r.Images?.Image ?? [];
}

ev("phase-b-begin", { action: "gated DeleteSnapshot of single orphan", target: ORPHAN_SNAP });

// ---- FRESH gate re-check (no cached state from Phase A) ----
const snaps = await listSnapshots();
const imgs = await targetedImages();
const orphan = snaps.find((s) => s.SnapshotId === ORPHAN_SNAP);
const keepSnap = snaps.find((s) => s.SnapshotId === KEEP_SNAP);
const keepImg = imgs.find((i) => i.ImageId === KEEP_IMAGE);
const deletedImgFound = imgs.some((i) => i.ImageId === DELETED_IMAGE);

const gate = {
  orphan_exists: Boolean(orphan),
  orphan_usage_none: orphan ? String(orphan.Usage).toLowerCase() === "none" : false,
  orphan_status_accomplished: orphan ? orphan.Status === "accomplished" : false,
  deleted_image_absent: !deletedImgFound,
  keep_snapshot_intact: Boolean(keepSnap) && String(keepSnap.Usage).toLowerCase() === "image",
  keep_image_intact: Boolean(keepImg) && keepImg.Status === "Available",
};
ev("phase-b-gate", { gate, orphan_before: orphan ?? "NOT_FOUND" });

const gateOpen = Object.values(gate).every(Boolean);
if (!gateOpen) {
  ev("phase-b-blocked", { reason: "SNAPSHOT_CLEANUP_BLOCKED: gate not fully open", gate });
  writeFileSync(BASE + "/phase-b-result.json", JSON.stringify({ outcome: "SNAPSHOT_CLEANUP_BLOCKED", gate }, null, 1));
  console.log("SNAPSHOT_CLEANUP_BLOCKED");
  process.exit(2);
}

// ---- Single narrow delete ----
const del = await rpc({ Action: "DeleteSnapshot", RegionId: REGION, SnapshotId: ORPHAN_SNAP });
ev("delete-snapshot-called", { target: ORPHAN_SNAP, response: { RequestId: del.RequestId } });

// ---- Poll until NOT_FOUND ----
let finalState = "STILL_PRESENT";
for (let i = 1; i <= 40; i++) {
  await sleep(10_000);
  const cur = await listSnapshots();
  const found = cur.find((s) => s.SnapshotId === ORPHAN_SNAP);
  if (!found) {
    finalState = "NOT_FOUND";
    ev("poll-snapshot-gone", { attempt: i, state: finalState });
    break;
  }
  if (i % 3 === 0) ev("poll-snapshot-pending", { attempt: i, status: found.Status, usage: found.Usage });
}
ev("poll-final", { target: ORPHAN_SNAP, final_state: finalState });

// ---- Post-delete protection check ----
const postSnaps = await listSnapshots();
const postImgs = await targetedImages();
const post = {
  orphan_snapshot: postSnaps.some((s) => s.SnapshotId === ORPHAN_SNAP) ? "STILL_PRESENT" : "NOT_FOUND",
  keep_snapshot: postSnaps.find((s) => s.SnapshotId === KEEP_SNAP)
    ? { present: true, usage: postSnaps.find((s) => s.SnapshotId === KEEP_SNAP).Usage }
    : { present: false },
  keep_image: postImgs.find((i) => i.ImageId === KEEP_IMAGE)
    ? { present: true, status: postImgs.find((i) => i.ImageId === KEEP_IMAGE).Status }
    : { present: false },
  remaining_snapshot_count: postSnaps.length,
};
ev("post-delete-protection-check", post);

const outcome =
  finalState === "NOT_FOUND" && post.keep_snapshot.present && post.keep_image.present
    ? "ORPHAN_DELETED_KEEP_INTACT"
    : "INCONSISTENT";
ev("phase-b-end", { outcome, deleted_at: new Date().toISOString() });
writeFileSync(
  BASE + "/phase-b-result.json",
  JSON.stringify({ outcome, gate, poll_final: finalState, post, deleted_at: new Date().toISOString() }, null, 1),
);
console.log("PHASE_B_DONE", outcome);
