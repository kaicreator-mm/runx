// H4b: complete the strict-SSH gate from the surviving primary artifacts.
// The positive login already succeeded (SSH_RC=0, HK_PROBE_OK, /tmp/hk-probe.out).
// Here: (1) equality CP-trusted pin (rendered known_hosts) vs actual worker key
// read over the strict channel; (2) tamper negative; (3) bogus-lease negative;
// (4) admission-path journal evidence; (5) consolidated JSON evidence file.
import { ev, cpCmd, loadState } from "./lib.mjs";

const st = loadState();
if (!st.worker?.lease) throw new Error("no worker in state");
const lease = st.worker.lease;

const r = await cpCmd([
  "set -u",
  "export LC_ALL=C",
  "ALIAS=$(grep -oE '^Host runx-instance-[A-Za-z0-9._:-]+' /root/.ssh/i85x-sshconfig | head -1 | cut -d' ' -f2)",
  "test -n \"$ALIAS\" || { echo NO_ALIAS; exit 11; }",
  // 1) equality: the PIN (rendered by worker_ssh_info from the CP-trusted
  //    WorkerHostKeyRecord) vs the ACTUAL key read over the strict channel
  "PIN_KEY=$(grep -E \"^runx-instance-\" /root/.ssh/i85x-known_hosts | awk '{print $3}')",
  "ACTUAL_KEY=$(grep -E '^ssh-ed25519 ' /tmp/hk-probe.out | head -1 | awk '{print $2}')",
  "echo PIN_LEN=${#PIN_KEY} ACTUAL_LEN=${#ACTUAL_KEY}",
  'if [ -n "$PIN_KEY" ] && [ "$PIN_KEY" = "$ACTUAL_KEY" ]; then echo CP_TRUSTED_EQUALS_ACTUAL; else echo KEY_MISMATCH; exit 14; fi',
  // 2) tamper negative: flip last base64 char of the instance pin -> must FAIL
  "KH_TMP=$(mktemp)",
  "awk '{if ($1 ~ /^runx-instance-/ && !done) { last=substr($3,length($3),1); $3=substr($3,1,length($3)-1) (last==\"Q\"?\"R\":\"Q\"); done=1 } print}' /root/.ssh/i85x-known_hosts > \"$KH_TMP\"",
  "cmp -s /root/.ssh/i85x-known_hosts \"$KH_TMP\" && { echo TAMPER_AWK_NOOP; exit 17; }",
  "ssh -F /root/.ssh/i85x-sshconfig -o BatchMode=yes -o UserKnownHostsFile=\"$KH_TMP\" -o ConnectTimeout=15 \"$ALIAS\" 'echo SHOULD_NOT_RUN' >/tmp/hk-neg.out 2>/tmp/hk-neg.err",
  "RC2=$?",
  "echo NEG_SSH_RC=$RC2",
  "tail -2 /tmp/hk-neg.err",
  'if [ "$RC2" -eq 0 ]; then echo TAMPER_ACCEPTED_BAD; exit 15; fi',
  "grep -qi 'host key verification failed\\|host key has changed\\|possible DNS spoofing' /tmp/hk-neg.err && echo TAMPER_BLOCKED_STRICT || echo TAMPER_FAILED_RC$RC2",
  "rm -f \"$KH_TMP\"",
  // 3) bogus lease negative
  "NEGLEASE=lease-nope-$(date +%s)",
  "node /root/mcpcall.mjs tools/call '{\"name\":\"worker_ssh_info\",\"arguments\":{\"lease_id\":\"'\"$NEGLEASE\"'\"}}' > /tmp/sshinfo-neg.json 2>/tmp/sshinfo-neg.err",
  "RCNEG=$?",
  "echo NEG_LEASE_RC=$RCNEG",
  'STATUS=$(node -e \'let c;try{const r=require("/tmp/sshinfo-neg.json");c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r}catch(e){c={status:"INVALID"}};console.log(c.status)\' 2>/dev/null || cat /tmp/sshinfo-neg.err | head -c 200)',
  "echo NEG_STATUS=$STATUS",
  'if [ "$STATUS" = "AVAILABLE" ]; then echo BOGUS_LEASE_AVAILABLE_BAD; exit 16; fi',
  // 4) admission-path journal evidence (gateway sshd Accepted + runx-ssh@ unit)
  "journalctl -u 'runx-ssh@*' --no-pager --since '-12 min' 2>/dev/null | grep -E 'Accepted|Failed|Started' | tail -8 || true",
  // 5) consolidated evidence file (no secrets: keys are PUBLIC host keys)
  "node -e 'const fs=require(\"fs\");const kh=fs.readFileSync(\"/root/.ssh/i85x-known_hosts\",\"utf8\");const pin=kh.split(\"\\n\").find(l=>l.startsWith(\"runx-instance-\"))||\"\";const probe=fs.readFileSync(\"/tmp/hk-probe.out\",\"utf8\");const actual=(probe.match(/^ssh-ed25519 [A-Za-z0-9+\\/=]+/m)||[\"\"])[0];const ev={lease_id:process.argv[1],pin_line_prefix:pin.split(\" \").slice(0,2).join(\" \"),pin_key_sha256:require(\"crypto\").createHash(\"sha256\").update((pin.split(\" \")[2]||\"\")).digest(\"hex\"),actual_key_sha256:require(\"crypto\").createHash(\"sha256\").update((actual.split(\" \")[1]||\"\")).digest(\"hex\"),strict_login_ok:probe.includes(\"HK_PROBE_OK\"),worker_hostname:(probe.match(/^i[A-Za-z0-9]+/m)||[\"\"])[0]};fs.writeFileSync(\"/export/cell/i85x-hk-evidence/strict-ssh-gate.json\",JSON.stringify(ev,null,1));console.log(JSON.stringify(ev))' " + lease,
  "echo H4B_ALL_OK",
].join("\n"), 300);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-24).join("\n"));
ev("strict-ssh-gate-complete", {
  exit: r.exit,
  equal: r.out.includes("CP_TRUSTED_EQUALS_ACTUAL"),
  tamper_blocked: r.out.includes("TAMPER_BLOCKED_STRICT"),
  bogus_lease_typed: r.out.includes("NEG_STATUS="),
});
if (r.exit !== 0) process.exit(1);
console.log("H4B_OK");
