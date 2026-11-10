import { cpCmd, ev } from "./aliyun.mjs";
const r = await cpCmd(`tail -8 /export/cell/i637-evidence/events.ndjson; echo ---; cd /root/i637 && /usr/local/bin/node legA3.mjs 2>&1 | head -12`, 600);
console.log(r.out.slice(0, 1500));
ev("cellev", { exit: r.exit });
