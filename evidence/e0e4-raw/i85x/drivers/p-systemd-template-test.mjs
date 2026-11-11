// probe: does this systemd (255) instantiate a TEMPLATE Service= for Accept=yes sockets?
import { cpCmd } from "./lib.mjs";
const r = await cpCmd([
  "set -u",
  "cat > /etc/systemd/system/i85x-t@.service <<'EOF'\n[Unit]\nDescription=t %i\n[Service]\nType=simple\nExecStart=/bin/sleep 3\nStandardInput=socket\nEOF",
  "cat > /etc/systemd/system/i85x-tgw.socket <<'EOF'\n[Unit]\nDescription=t gw\n[Socket]\nListenStream=127.0.0.1:45678\nAccept=yes\nService=i85x-t@.service\nEOF",
  "systemctl daemon-reload",
  "systemctl start i85x-tgw.socket; sleep 1",
  "systemctl is-active i85x-tgw.socket || true",
  "python3 -c \"import socket,time; s=socket.create_connection(('127.0.0.1',45678)); time.sleep(2); s.close()\" &",
  "sleep 1",
  "systemctl list-units --all 'i85x-t@*' --no-legend || echo NO_INSTANCE_SPAWNED",
  "journalctl -u i85x-tgw.socket --no-pager -n 5 | tail -5",
  "systemctl stop i85x-tgw.socket 2>/dev/null; rm -f /etc/systemd/system/i85x-tgw.socket /etc/systemd/system/i85x-t@.service; systemctl daemon-reload",
].join("\n"), 120);
console.log(r.out);
