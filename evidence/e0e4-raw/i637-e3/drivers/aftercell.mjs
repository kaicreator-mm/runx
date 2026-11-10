import { cpCmd, ev } from "./aliyun.mjs";
const r = await cpCmd(`
set -x
systemctl is-active squid nfs-server || true
systemctl is-active i637-mcp || true
if ! systemctl is-active --quiet i637-mcp; then
  systemd-run --unit=i637-mcp --property=EnvironmentFile=/root/i637.env -p WorkingDirectory=/opt/runx637 -p Restart=on-failure -p RestartSec=3 /usr/local/bin/node --experimental-transform-types packages/cli/src/main.ts mcp --config /opt/runx637/ecf637.config.json --port 18789
  sleep 6
fi
systemctl is-active i637-mcp
curl -s -o /dev/null -w "mcp_noauth=%{http_code}\n" http://127.0.0.1:18789/mcp
`, 120);
console.log(r.out);
ev("aftercell", { exit: r.exit });
