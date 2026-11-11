// probe: bridge identity vs env values (run from file, not -e, to avoid local expansion)
import { cpCmd } from "./lib.mjs";
const r = await cpCmd([
  "set -eu",
  "TOK=$(grep '^ECF_WORKER_SSH_CP_TOKEN=' /root/i85x.env | cut -d= -f2-)",
  'curl -s -H "Authorization: Bearer $TOK" http://127.0.0.1:18899/v1/worker-ssh/identity',
  "echo",
  "echo ---ENVFP---",
  "grep '^ECF_SSH_GATEWAY_ID=' /root/i85x.env",
  "grep '^ECF_SSH_GATEWAY_HOST_PUBLIC_KEY=' /root/i85x.env | cut -d= -f2- | ssh-keygen -lf - | awk '{print $2}'",
  "grep '^ECF_SSH_CLIENT_GATEWAY_PUBLIC_KEY=' /root/i85x.env | cut -d= -f2- | ssh-keygen -lf - | awk '{print $2}'",
].join("\n"), 120);
console.log(r.out);
