// i847 E3 P2: stage config + env on the Cell, start serve (CP+runner+MCP facade in-process).
import { readFileSync } from "node:fs";
const configJson = readFileSync("C:/xDev/kAiCreator/_tmp/i847-lbuilder-zcode/ecf847.config.json", "utf8");
const { cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");

const stage = `
set -eu
mkdir -p /opt/runx847/storage
cat > /opt/runx847/ecf847.config.json <<'CFGEOF'
${configJson}
CFGEOF
grep -E '^ALIBABA_CLOUD_ACCESS_KEY_(ID|SECRET)=' /root/i637.env > /root/i847.env
grep -E '^ECF_MCP_TOKEN=' /root/i637.env >> /root/i847.env
echo 'ECF_AGENT_SECRET=i847-e3-secret-32-chars-zzzzzzz' >> /root/i847.env
chmod 600 /root/i847.env
systemctl stop i847-serve 2>/dev/null || true; systemctl reset-failed i847-serve 2>/dev/null || true
systemd-run --unit=i847-serve --property=EnvironmentFile=/root/i847.env -p WorkingDirectory=/opt/runx847 /usr/local/bin/node --experimental-transform-types packages/cli/src/main.ts serve --config /opt/runx847/ecf847.config.json --mcp-port 8899
sleep 6
systemctl is-active i847-serve
curl -s http://127.0.0.1:18791/v1/health
echo
journalctl -u i847-serve -n 12 --no-pager | tail -12
`;
const r = await cpCmd(stage, 120);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-16).join("\n"));
