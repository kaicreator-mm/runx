// probe: manual strict ssh attempt with full error capture (no set -e kill)
import { cpCmd } from "./lib.mjs";
const r = await cpCmd([
  "set -u",
  "export LC_ALL=C",
  "ALIAS=$(grep -oE '^Host runx-instance-[A-Za-z0-9._:-]+' /root/.ssh/i85x-sshconfig | head -1 | cut -d' ' -f2)",
  "echo ALIAS=$ALIAS",
  "ssh -vv -F /root/.ssh/i85x-sshconfig -o BatchMode=yes -o ConnectTimeout=15 \"$ALIAS\" 'echo HK_PROBE_OK' >/tmp/hk-dbg.out 2>/tmp/hk-dbg.err",
  "echo RC=$?",
  "echo ---STDOUT---; cat /tmp/hk-dbg.out",
  "echo ---STDERR-TAIL---; tail -25 /tmp/hk-dbg.err",
  "echo ---GATEWAY-ATTEMPT---; journalctl -u 'runx-ssh@*' --no-pager -n 15 2>/dev/null | tail -15 || true",
  "echo ---UNITS---; systemctl list-units --all 'runx-ssh@*' --no-legend || true",
].join("\n"), 240);
console.log(r.out);
