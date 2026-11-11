// probe: install the systemd-255-compatible gateway dispatcher, swap wrapper, restart serve
import { readFileSync } from "node:fs";
import { cpCmd, ev } from "./lib.mjs";
const py = readFileSync("C:/xDev/kAiCreator/_tmp/i85x-hk/gw-dispatch.py", "utf8");
const wrapper = readFileSync("C:/xDev/kAiCreator/_tmp/i85x-hk/serve-trusted.mjs", "utf8");
const r = await cpCmd([
  "set -eu",
  `cat > /usr/local/bin/runx-gw-dispatch.py <<'PYEOF'\n${py}\nPYEOF`,
  "chmod 755 /usr/local/bin/runx-gw-dispatch.py",
  "python3 -m py_compile /usr/local/bin/runx-gw-dispatch.py && echo PY_OK",
  "cat > /etc/systemd/system/runx-gw-dispatch.service <<'DEOF'\n[Unit]\nDescription=runx Cell Gateway connection dispatcher (systemd 255 compatible)\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=/usr/bin/python3 /usr/local/bin/runx-gw-dispatch.py\nRestart=on-failure\nRestartSec=2\n\n[Install]\nWantedBy=multi-user.target\nDEOF",
  "systemctl stop runx-ssh-gateway.socket 2>/dev/null || true",
  "rm -f /etc/systemd/system/runx-ssh-gateway.socket /etc/systemd/system/runx-ssh@.service",
  "systemctl daemon-reload",
  `cat > /opt/runx85x/serve-trusted.mjs <<'WRAP'\n${wrapper}\nWRAP`,
  "systemctl restart i85x-serve",
  "INV=$(systemctl show -p InvocationID --value i85x-serve)",
  "for i in $(seq 1 30); do",
  '  J=$(journalctl -u i85x-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager 2>/dev/null | tail -n 60)',
  '  echo "$J" | grep -q "ssh gateway: dedicated session admission open" && break',
  '  systemctl is-active --quiet i85x-serve || { echo SERVE_DIED; journalctl -u i85x-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | tail -n 25; exit 5; }',
  "  sleep 3",
  "done",
  'journalctl -u i85x-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | grep -E "ssh gateway" | tail -2',
  "systemctl is-active runx-gw-dispatch.service",
  "ss -ltn 'sport = :22' | tail -1",
  "echo DISPATCH_READY",
].join("\n"), 300);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-10).join("\n"));
ev("gateway-dispatch-installed", { exit: r.exit });
if (r.exit !== 0) process.exit(1);
console.log("DISPATCH_OK");
