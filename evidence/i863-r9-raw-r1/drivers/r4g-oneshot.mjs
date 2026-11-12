// r4g: final consumer leg — heredoc body built from an explicit line array
// (real newlines at JS runtime, never escaped-literal), all gates set -e safe.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { ev, cpCmd, rpc, loadState, saveState, REGION } from "./lib.mjs";

const st = loadState();
const workerKey = "r863-worker-" + randomBytes(8).toString("hex");
const pubkey = readFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/i853-ssh.pub", "utf8").trim();
saveState({ ...st, workerRequestKey: workerKey });

const createArgs = JSON.stringify({
  request_key: workerKey,
  max_seconds: 1500,
  interruptible: true,
  ssh_public_key: pubkey,
  image_build_request_key: st.requestKey,
});

const inspectLines = [
  'echo "=SECRET_SCAN_BEGIN="',
  'grep -rIloE "BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY|LTAI[A-Za-z0-9]{12,}|sk-[A-Za-z0-9]{20,}|ECF_MCP_TOKEN=|ECF_AGENT_SECRET=|ALIBABA_CLOUD_ACCESS_KEY" /root /etc /home /var/lib/ecf /run 2>/dev/null | grep -vE "authorized_keys|known_hosts" | head -10 || true',
  'echo "=SECRET_SCAN_END="',
  'echo "=PERSISTENCE_BEGIN="',
  'systemctl list-unit-files --state=enabled --no-pager 2>/dev/null | grep -iE "ecf|runx|zcode" | head -8 || true',
  'crontab -l 2>/dev/null | head -4 || echo NO_ROOT_CRON',
  'ls /etc/cron.d/ 2>/dev/null | head -4 || echo NO_CRON_D',
  'echo "=PERSISTENCE_END="',
  'echo "=LISTENERS_BEGIN="',
  'ss -ltn 2>/dev/null | head -8',
  'echo "=LISTENERS_END="',
  'echo "=HOSTKEY_REGEN_BEGIN="',
  'ls -la /etc/ssh/ssh_host_ed25519_key* 2>/dev/null',
  'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null',
  'stat -c "%y %n" /etc/ssh/ssh_host_ed25519_key 2>/dev/null',
  'echo "=HOSTKEY_REGEN_END="',
  'echo "=AGENT_STATE_BEGIN="',
  'ls /run/ecf-agent-token 2>/dev/null || echo NO_AGENT_TOKEN_ON_WORKER',
  'tail -3 /var/log/ecf-agent-handler.log 2>/dev/null || echo NO_HANDLER_LOG',
  'echo "=AGENT_STATE_END="',
];
const heredocBody = inspectLines.join("\n");

const combinedScript = [
  "set -eu",
  "export LC_ALL=C",
  "cd /opt/runx863",
  `CREATE_OUT=$(node /opt/runx863/packages/mcp/i863-mcpclient.mjs worker_create '${createArgs}')`,
  'echo "$CREATE_OUT" | grep -q TOOL_RESULT || { echo CREATE_FAILED; echo "$CREATE_OUT" | tail -2; exit 4; }',
  'PARSE=$(echo "$CREATE_OUT" | node -e \'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const l=d.split("\\n").find(x=>x.startsWith("TOOL_RESULT"));const r=JSON.parse(l.slice(12));const c=JSON.parse(r.content[0].text);console.log(c.worker.lease_id+"|"+c.worker.resource_id+"|"+c.worker.node_image_revision_id)})\')',
  'LEASE_ID=$(echo "$PARSE" | cut -d"|" -f1)',
  'RID=$(echo "$PARSE" | cut -d"|" -f2)',
  'REVPIN=$(echo "$PARSE" | cut -d"|" -f3)',
  "echo LEASE=$LEASE_ID RID=$RID REVPIN=$REVPIN",
  `test "$REVPIN" = ${JSON.stringify(st.revisionId)} || { echo REVISION_PIN_MISMATCH; exit 5; }`,
  "echo PIN_OK",
  "READY=no",
  "for i in $(seq 1 32); do",
  `  S=$(node /opt/runx863/packages/mcp/i863-mcpclient.mjs worker_status '{"lease_id":"'$LEASE_ID'"}' 2>/dev/null | grep TOOL_RESULT || true)`,
  '  if echo "$S" | grep -q \'"ready":true\'; then READY=yes; echo READY_AT_T+$((i*15)); break; fi',
  "  sleep 15",
  "done",
  'test "$READY" = yes || { echo NEVER_READY; exit 6; }',
  "AVAIL=no",
  "for i in $(seq 1 24); do",
  `  node /opt/runx863/packages/mcp/i863-mcpclient.mjs worker_ssh_info '{"lease_id":"'$LEASE_ID'"}' > /tmp/w863-sshinfo.json 2>/dev/null || true`,
  '  if grep -q \'"status":"AVAILABLE"\' /tmp/w863-sshinfo.json; then AVAIL=yes; echo SSHINFO_AVAILABLE_AT_T+$((i*15)); break; fi',
  "  sleep 15",
  "done",
  'test "$AVAIL" = yes || { echo SSH_INFO_NEVER_AVAILABLE; exit 9; }',
  'cp /tmp/w863-sshinfo.json /export/cell/i863-r9-evidence/worker-ssh-info.json',
  'node -e \'const fs=require("fs");const d=fs.readFileSync("/tmp/w863-sshinfo.json","utf8");const l=d.split("\\n").find(x=>x.startsWith("TOOL_RESULT"));const r=JSON.parse(l.slice(12));const c=JSON.parse(r.content[0].text);fs.mkdirSync("/root/.ssh",{recursive:true});fs.writeFileSync("/root/.ssh/i863-sshconfig",c.client_config.config);fs.writeFileSync("/root/.ssh/i863-known_hosts",c.client_config.known_hosts);fs.chmodSync("/root/.ssh/i863-sshconfig",0o600);fs.chmodSync("/root/.ssh/i863-known_hosts",0o600)\'',
  'ALIAS=$(grep -oE "^Host runx-instance-[A-Za-z0-9._:-]+" /root/.ssh/i863-sshconfig | head -1 | cut -d" " -f2)',
  'test -n "$ALIAS" || { echo NO_ALIAS; exit 11; }',
  'echo ALIAS=$ALIAS',
  'timeout 90 ssh -F /root/.ssh/i863-sshconfig -o BatchMode=yes "$ALIAS" \'echo HK_PROBE_OK; hostname; whoami; uname -r; cat /etc/ssh/ssh_host_ed25519_key.pub\' > /tmp/hk863.out 2>/tmp/hk863.err; RC=$?',
  'echo SSH_RC=$RC',
  'cat /tmp/hk863.out; tail -3 /tmp/hk863.err || true',
  'test $RC -eq 0 || { echo STRICT_LOGIN_FAILED; exit 12; }',
  'grep -q HK_PROBE_OK /tmp/hk863.out || { echo PROBE_OUTPUT_MISSING; exit 13; }',
  'ACTUAL=$(grep "^ssh-ed25519 " /tmp/hk863.out | head -1)',
  'TRUSTED=$(node -e \'const fs=require("fs");const d=fs.readFileSync("/tmp/w863-sshinfo.json","utf8");const l=d.split("\\n").find(x=>x.startsWith("TOOL_RESULT"));const r=JSON.parse(l.slice(12));const c=JSON.parse(r.content[0].text);process.stdout.write(c.target.host_key_fingerprint+" "+c.target.host_public_key)\')',
  'printf "%s" "$TRUSTED" | grep -q "$(printf "%s" "$ACTUAL" | awk \'{print $2}\')" && echo CP_TRUSTED_EQUALS_ACTUAL || { echo KEY_MISMATCH; exit 14; }',
  // ---- inspection FIRST (grant freshest), heredoc from a real multiline string
  "set +e",
  `timeout 120 ssh -F /root/.ssh/i863-sshconfig -o BatchMode=yes "$ALIAS" 'bash -s' > /tmp/i863-inspect.out 2>/tmp/i863-inspect.err <<'INSEOF'
${heredocBody}
INSEOF`,
  "IRC=$?",
  "set -e",
  'echo INSPECT_RC=$IRC',
  'cat /tmp/i863-inspect.out',
  'cp /tmp/i863-inspect.out /export/cell/i863-r9-evidence/worker-inspect.out',
  // ---- tamper negative (set -e safe), immediately after
  'KH_TMP=$(mktemp)',
  `awk '{if ($1 ~ /^runx-instance-/ && !done) { last=substr($3,length($3),1); $3=substr($3,1,length($3)-1) (last=="Q"?"R":"Q"); done=1 } print}' /root/.ssh/i863-known_hosts > "$KH_TMP"`,
  'cmp -s /root/.ssh/i863-known_hosts "$KH_TMP" && { echo TAMPER_SED_NOOP; exit 17; }',
  'RC2=0; timeout 90 ssh -F /root/.ssh/i863-sshconfig -o BatchMode=yes -o UserKnownHostsFile="$KH_TMP" "$ALIAS" \'echo SHOULD_NOT_RUN\' >/tmp/hk863-neg.out 2>/tmp/hk863-neg.err || RC2=$?',
  'echo NEG_SSH_RC=$RC2',
  'test $RC2 -ne 0 || { echo TAMPER_ACCEPTED_BAD; exit 15; }',
  'grep -qi "host key verification failed\\|host key has changed\\|possible DNS spoofing" /tmp/hk863-neg.err && echo TAMPER_BLOCKED_STRICT || echo TAMPER_REFUSED_NONKEY_TEXT_RC$RC2',
  'tail -3 /tmp/hk863-neg.err || true',
  'rm -f "$KH_TMP"',
  'cp /tmp/hk863.out /tmp/hk863.err /tmp/hk863-neg.out /tmp/hk863-neg.err /export/cell/i863-r9-evidence/ 2>/dev/null || true',
  'echo WORKER_LEASE_INFO $LEASE_ID $RID',
  'echo ONE_SHOT_OK',
].join("\n");

const { writeFileSync } = await import("node:fs");
writeFileSync("C:/xDev/kAiCreator/runx/_tmp/r9-final/e3/r4g-emitted.sh", combinedScript);

const r = await cpCmd(combinedScript, 1500);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-50).join("\n"));
ev("consumer-one-shot-r4g", {
  exit: r.exit,
  strict_login: r.out.includes("CP_TRUSTED_EQUALS_ACTUAL"),
  tamper_refused: r.out.includes("TAMPER_BLOCKED_STRICT") || r.out.includes("TAMPER_REFUSED_NONKEY_TEXT"),
  inspection_done: r.out.includes("HOSTKEY_REGEN_END"),
});
if (r.exit !== 0) process.exit(1);

const leaseLine = r.out.split("\n").find((l) => l.startsWith("WORKER_LEASE_INFO "));
const parts = (leaseLine ?? "").split(" ");
const leaseId = parts[1];
const rid = parts[2];
saveState({ ...st, worker: { lease: leaseId, rid } });

const rel = await cpCmd([
  "set -eu",
  "cd /opt/runx863",
  `node /opt/runx863/packages/mcp/i863-mcpclient.mjs worker_release '${JSON.stringify({ lease_id: leaseId })}' > /tmp/w863-rel.json 2>&1 || true`,
  "grep TOOL_RESULT /tmp/w863-rel.json | head -c 400 || echo RELEASE_READBACK_EMPTY",
].join("\n"), 120);
ev("worker-release-called", { out: rel.out.split("\n").slice(-2) });

let gone = false;
if (rid) {
  for (let i = 0; i < 24; i++) {
    await new Promise((res) => setTimeout(res, 10000));
    const inst = await rpc({ Action: "DescribeInstances", RegionId: REGION, InstanceIds: JSON.stringify([rid]) });
    if ((inst.Instances?.Instance ?? []).length === 0) { gone = true; break; }
  }
}
ev("worker-absent", { gone, rid });
console.log("WORKER_ABSENT", gone);
if (!gone) process.exit(1);
console.log("R4G_OK");
