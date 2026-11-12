// Release all orphaned worker leases explicitly, then confirm provider absence.
import { ev, cpCmd, rpc, loadState, REGION } from "./lib.mjs";

const orphans = [
  { lease: "lease-0935e680-328a-4cf1-a695-50bc3681b4b0", rid: "i-t4n6m4ki2gyfbet8bn5d" },
  { lease: "lease-e60168dc-2900-4a12-a0fb-c325354ba1ba", rid: "i-t4nip804w8u2u3zfq9em" },
  { lease: "lease-00ad8922-70d8-4e92-9589-3054a55c4b32", rid: "i-t4ndrgerpygqou5rxz2w" },
  { lease: "lease-a05fe55c-37f8-445f-966a-aa25451a6d93", rid: "i-t4n70h2h4gjmb9bgc1ga" },
];

for (const o of orphans) {
  const rel = await cpCmd([
    "set -eu",
    "cd /opt/runx863",
    `node /opt/runx863/packages/mcp/i863-mcpclient.mjs worker_release '${JSON.stringify({ lease_id: o.lease })}' > /tmp/rel-tmp.json 2>&1 || true`,
    "grep TOOL_RESULT /tmp/rel-tmp.json | head -c 260 || echo EMPTY",
  ].join("\n"), 90);
  ev("orphan-release-called", { lease: o.lease, out: rel.out.split("\n").slice(-1) });
}

// provider absence for all rids
for (const o of orphans) {
  let gone = false;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 10000));
    try {
      const inst = await rpc({ Action: "DescribeInstances", RegionId: REGION, InstanceIds: JSON.stringify([o.rid]) });
      if ((inst.Instances?.Instance ?? []).length === 0) { gone = true; break; }
    } catch { /* retry */ }
  }
  ev("orphan-absent", { rid: o.rid, gone });
  console.log("ORPHAN", o.rid, gone ? "ABSENT" : "STILL_PRESENT");
}
console.log("ORPHANS_DONE");
