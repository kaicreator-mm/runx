// Q6c: put task A's artifact on the NFS evidence plane + sha256 + full anchors.
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const { workerA } = loadState();
const r = await cpCmd([
  "set -eu",
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} 'cp /root/run/tally-knowledge-store-invariants.md /cell/i853-evidence/taskA-artifact.md && sha256sum /root/run/tally-knowledge-store-invariants.md'`,
  "sha256sum /export/cell/i853-evidence/taskA-artifact.md",
  "for A in TestStoreRejectsInvalidProof TestStoreRequiresRepro TestLookupExactComboMismatchStale; do C=$(grep -c \"$A\" /export/cell/i853-evidence/taskA-artifact.md || true); echo \"ANCHOR_NFS_A [$A] x$C\"; done",
  "head -6 /export/cell/i853-evidence/taskA-artifact.md",
].join("\n"), 120);
console.log(r.out);
const sha = (r.out.match(/^[0-9a-f]{64}/m) ?? [""])[0];
ev("task-a-artifact-nfs", { sha256: sha });
saveState({ ...loadState(), taskAArtifactSha: sha });
if (!sha) process.exit(1);
