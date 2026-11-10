// Q6b: content anchors on task A's artifact BEFORE snapshotting.
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const { workerA } = loadState();
const r = await cpCmd([
  "set -eu",
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} 'wc -c /root/run/tally-knowledge-store-invariants.md; for A in "TestStoreRejectsInvalidProof" "TestStoreRequiresRepro" "TestLookupExactComboMismatchStale" "TestLookupFuzzyLeads" "ErrInvalidProof" "gitwriter" "LookupExact" "LookupFuzzy" "comboStale" "RETIRED"; do C=$(grep -c "$A" /root/run/tally-knowledge-store-invariants.md || true); echo "ANCHOR_A [$A] x$C"; done; grep -cE "DEEPSEEK_API_KEY=|ALIBABA_CLOUD_ACCESS|BEGIN OPENSSH|ghp_|github_pat_" /root/run/tally-knowledge-store-invariants.md || echo SECRET_SCAN_CLEAN_A'`,
  "R=$(cat /export/cell/i853-evidence/taskA-result.json); for A in TestStoreRejectsInvalidProof TestLookupExactComboMismatchStale TestLookupFuzzyLeads ErrInvalidProof gitwriter; do C=$(echo \"$R\" | grep -c \"$A\" || true); echo \"ANCHOR_PUB [$A] x$C\"; done",
].join("\n"), 120);
console.log(r.out);
ev("task-a-anchors", { out: r.out.split("\n").slice(0, 16) });
saveState({ ...loadState(), taskAArtifact: "/root/run/tally-knowledge-store-invariants.md" });
