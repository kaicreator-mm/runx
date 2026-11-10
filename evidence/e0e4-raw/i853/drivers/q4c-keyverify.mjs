// Q4c: correct keyscan-vs-actual equality check (last-field key bodies).
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const r = await cpCmd([
  "set -eu",
  "K1=$(awk '{print $NF}' /root/i853-kh-a)",
  "K2=$(awk '{print $NF}' /tmp/actual-a.key)",
  'test -n "$K1" && test "$K1" = "$K2" && echo SCAN_KEY_EQ_ACTUAL',
  "sha256sum /tmp/actual-a.key | cut -c1-16",
  "cp /root/i853-kh-a /export/cell/i853-evidence/known_hosts-a.keyscan",
  "echo KEYVERIFY_DONE",
].join("\n"), 90);
console.log(r.out);
ev("hostkey-scanverify", { exit: r.exit });
if (r.exit !== 0) process.exit(1);
saveState({ ...loadState(), hostkeyADone: true });
