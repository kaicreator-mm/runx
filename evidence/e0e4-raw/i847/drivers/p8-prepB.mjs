// Prep worker B: long-running unit, restore snapshot A (no secrets), stage provider.
import { readFileSync } from "node:fs";
const { rpc, REGION, cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
const inst = await rpc({ Action: "DescribeInstances", RegionId: REGION, "InstanceId.1": "i-t4nbplhgtwspvuhesuv4" });
const ip = inst.Instances?.Instance?.[0]?.VpcAttributes?.PrivateIpAddress?.IpAddress?.[0];
console.log("workerB ip:", ip);

const unit = [
  "[Unit]",
  "Description=ECF Cell agent entry (manifest-driven bootstrap)",
  "Wants=network-online.target",
  "After=network-online.target",
  "[Service]",
  "Type=simple",
  "ExecStart=/usr/local/lib/ecf/agent-entry.sh",
  "Restart=on-failure",
  "RestartSec=10",
  "StandardOutput=append:/var/log/ecf-agent-entry.log",
  "StandardError=append:/var/log/ecf-agent-entry.log",
  "[Install]",
  "WantedBy=multi-user.target",
].join("\n");

const builderB64 = Buffer.from(readFileSync(new URL("./p4b-builder.js", import.meta.url), "utf8"), "utf8").toString("base64");
const url = JSON.parse(readFileSync("C:/xDev/kAiCreator/_tmp/i847-lbuilder-zcode/ds-url.json", "utf8")).url;

const script = [
  "set -eu",
  `cat > /tmp/unitB <<'UEOF'`,
  unit,
  "UEOF",
  `scp -i /root/i847-ssh -o StrictHostKeyChecking=no /tmp/unitB root@${ip}:/etc/systemd/system/ecf-agent-entry.service`,
  `ssh -i /root/i847-ssh -o StrictHostKeyChecking=no root@${ip} 'systemctl daemon-reload; systemctl restart ecf-agent-entry; sleep 2; systemctl is-active ecf-agent-entry; mkdir -p /root/run; cd /root && tar xzf /cell/agent-state/snapA.tar.gz && echo RESTORED; ls /root/.zcode | head -4'`,
  `curl -fsS -o /root/ds.env '${url}' && chmod 600 /root/ds.env`,
  `ssh -i /root/i847-ssh -o StrictHostKeyChecking=no root@${ip} "echo ${builderB64} | base64 -d > /root/stage.mjs"`,
  `ssh -i /root/i847-ssh -o StrictHostKeyChecking=no root@${ip} "node /root/stage.mjs" < /root/ds.env`,
  "shred -u /root/ds.env 2>/dev/null || rm -f /root/ds.env",
  "echo PREP_B_DONE",
].join("\n");
const r = await cpCmd(script, 240);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-8).join("\n"));
