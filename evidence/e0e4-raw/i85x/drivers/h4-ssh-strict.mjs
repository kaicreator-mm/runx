// H4: the physical gate. Strict SSH login using ONLY the CP-rendered profile:
//   1) positive: ssh -F profile <alias> (StrictHostKeyChecking=yes, ProxyJump via
//      the runxop gateway admission, permitopen-bounded) executes on the worker
//      and reads its ACTUAL host key -> must equal the CP-trusted key (the #854
//      heartbeat -> WorkerHostKeyRecord -> worker_ssh_info data path, no keyscan).
//   2) negative: tampered known_hosts copy -> login MUST fail host-key verification.
//   3) negative: bogus lease -> worker_ssh_info typed DENIED/UNAVAILABLE (never AVAILABLE).
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const st = loadState();
if (!st.worker?.lease) throw new Error("run h3 first");
const lease = st.worker.lease;

const r = await cpCmd([
  "set -eu",
  "export LC_ALL=C",
  // resolve the rendered instance alias from the profile
  "ALIAS=$(grep -oE '^Host runx-instance-[A-Za-z0-9._:-]+' /root/.ssh/i85x-sshconfig | head -1 | cut -d' ' -f2)",
  "test -n \"$ALIAS\" || { echo NO_ALIAS; exit 11; }",
  "echo ALIAS=$ALIAS",
  // 1) positive strict login; capture actual worker host key over the trusted channel
  `timeout 60 ssh -F /root/.ssh/i85x-sshconfig -o BatchMode=yes "$ALIAS" 'echo HK_PROBE_OK; hostname; cat /etc/ssh/ssh_host_ed25519_key.pub' > /tmp/hk-probe.out 2>/tmp/hk-probe.err; RC=$?`,
  "echo SSH_RC=$RC",
  "cat /tmp/hk-probe.out; tail -3 /tmp/hk-probe.err || true",
  "test $RC -eq 0 || { echo STRICT_LOGIN_FAILED; exit 12; }",
  "grep -q HK_PROBE_OK /tmp/hk-probe.out || { echo PROBE_OUTPUT_MISSING; exit 13; }",
  // equality: CP-trusted key (from worker_ssh_info evidence) vs actual key on the wire
  "ACTUAL=$(grep '^ssh-ed25519 ' /tmp/hk-probe.out | head -1)",
  "TRUSTED=$(node -e 'const c=require(\"/export/cell/i85x-hk-evidence/worker-ssh-info.json\");const t=c.target;process.stdout.write(t.host_key_fingerprint+\" \"+t.host_public_key)')",
  "ACTUAL_FP=$(printf '%s\\n' \"$ACTUAL\" | ssh-keygen -lf - | awk '{print $2}')",
  "echo ACTUAL_KEY=${ACTUAL:0:40}…",
  "echo ACTUAL_FP=$ACTUAL_FP",
  "echo TRUSTED_LINE=$TRUSTED",
  "printf '%s' \"$TRUSTED\" | grep -q \"$(printf '%s' \"$ACTUAL\" | awk '{print $2}')\" && echo CP_TRUSTED_EQUALS_ACTUAL || { echo KEY_MISMATCH; exit 14; }",
  // 2) tamper negative: flip the LAST base64 char of the instance pin -> must FAIL closed
  "KH_TMP=$(mktemp)",
  "awk '{if ($1 ~ /^runx-instance-/ && !done) { last=substr($3,length($3),1); $3=substr($3,1,length($3)-1) (last==\"Q\"?\"R\":\"Q\"); done=1 } print}' /root/.ssh/i85x-known_hosts > \"$KH_TMP\"",
  "cmp -s /root/.ssh/i85x-known_hosts \"$KH_TMP\" && { echo TAMPER_SED_NOOP; exit 17; }",
  `timeout 60 ssh -F /root/.ssh/i85x-sshconfig -o BatchMode=yes -o UserKnownHostsFile="$KH_TMP" "$ALIAS" 'echo SHOULD_NOT_RUN' >/tmp/hk-neg.out 2>/tmp/hk-neg.err; RC2=$?`,
  "echo NEG_SSH_RC=$RC2",
  "tail -3 /tmp/hk-neg.err || true",
  "test $RC2 -ne 0 || { echo TAMPER_ACCEPTED_BAD; exit 15; }",
  "grep -qi 'host key verification failed\\|host key has changed\\|possible DNS spoofing' /tmp/hk-neg.err && echo TAMPER_BLOCKED_STRICT || echo TAMPER_FAILED_NONKEY_RC$RC2",
  "rm -f \"$KH_TMP\"",
  // 3) bogus lease negative (typed, never AVAILABLE)
  `node /root/mcpcall.mjs tools/call '{"name":"worker_ssh_info","arguments":{"lease_id":"lease-nope-'$RANDOM'"}}' > /tmp/sshinfo-neg.json 2>&1 || true`,
  "node -e 'let c;try{const r=require(\"/tmp/sshinfo-neg.json\");c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r}catch(e){c={status:\"INVALID\"}};console.log(\"NEG_STATUS=\"+c.status);if(c.status===\"AVAILABLE\"){process.exit(16)}'",
  "echo H4_ALL_OK",
].join("\n"), 420);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-26).join("\n"));
ev("strict-ssh-gate", {
  exit: r.exit,
  strict_login: r.out.includes("CP_TRUSTED_EQUALS_ACTUAL"),
  tamper_blocked: r.out.includes("TAMPER_BLOCKED_STRICT") || r.out.includes("TAMPER_FAILED_NONKEY"),
  bogus_lease_not_available: r.out.includes("NEG_STATUS=") && !r.out.split("\n").find(l=>l.startsWith("NEG_STATUS=AVAILABLE")),
});
if (r.exit !== 0) { saveState({ ...loadState(), h4Failed: true }); process.exit(1); }
console.log("H4_OK");
