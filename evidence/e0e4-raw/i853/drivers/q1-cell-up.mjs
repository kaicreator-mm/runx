// Q1: budget record + start Cell + canary Cloud Assistant + tool inventory.
import { ev, cpCmd, rpc, REGION, CELL, loadState, saveState } from "./lib.mjs";

const budget = {
  prior_cumulative_worst_cny: 20,
  cap_cny: 21,
  unit_cell_payg_cny_per_h: 0.30,       // measured #659: ~5 CNY cents / 10 min
  unit_worker_spot_cny_per_h: 0.035,    // measured INFRA.md: SG e-c1m2.large spot 0.028-0.035
  plan_cell_h_worst: 2.0, plan_worker_h_worst: 1.5,
  increment_worst_cny: 0.30 * 2.0 + 0.035 * 1.5, // ≈0.65 + OSS KBs ≈ 0
};
budget.cumulative_worst_cny = budget.prior_cumulative_worst_cny + budget.increment_worst_cny;
ev("budget-gate", budget);
if (budget.cumulative_worst_cny > budget.cap_cny) {
  console.error("BUDGET_BLOCKED"); process.exit(9);
}

ev("cell-start-issued", { at: new Date().toISOString() });
let st = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
const cur = (st.InstanceStatuses?.InstanceStatus ?? []).find(i => i.InstanceId === CELL);
if (cur?.Status !== "Running") {
  await rpc({ Action: "StartInstance", RegionId: REGION, InstanceId: CELL });
}

// wait Running
let status = "";
for (let i = 0; i < 30; i++) {
  await new Promise(r => setTimeout(r, 5000));
  st = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
  status = (st.InstanceStatuses?.InstanceStatus ?? []).find(i => i.InstanceId === CELL)?.Status ?? "?";
  if (status === "Running") break;
}
ev("cell-status", { status });
if (status !== "Running") { console.error("CELL_NOT_RUNNING"); process.exit(8); }

// canary: Cloud Assistant ready + inventory (squid/nfs/node/pnpm/tcpdump/git)
const inv = await cpCmd([
  "set -eu",
  "echo CANARY $(date -u +%FT%TZ) uptime=$(cut -d. -f1 /proc/uptime)",
  "which squid nfsd node pnpm tcpdump git 2>/dev/null || true",
  "node -v",
  "test -f /root/i637.env && echo I637_ENV_PRESENT || echo I637_ENV_ABSENT",
  "ls /export/cell 2>/dev/null | head -5 || echo NO_EXPORT",
  "ls -la /opt/runx847/ecf847.config.json 2>/dev/null || echo NO_847CFG",
].join("\n"), 120);
console.log(inv.out);
ev("cell-canary", { out_tail: inv.out.split("\n").slice(0, 14) });
saveState({ ...loadState(), cellStartedAt: new Date().toISOString() });
