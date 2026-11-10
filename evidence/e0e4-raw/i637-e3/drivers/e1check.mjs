import { cpCmd, ev } from "./aliyun.mjs";
const r = await cpCmd(`
systemctl status i637-serve --no-pager 2>&1 | head -5
systemctl status i637-mcp --no-pager 2>&1 | head -4
journalctl -u i637-serve --no-pager 2>/dev/null | tail -8
cd /root/i637 && /usr/local/bin/node -e "
import('./mcp637.mjs').then(async (m) => {
  const st = m.payload(await m.call('worker_status', { lease_id: 'lease-e843f92d-5659-4f7b-8383-7a7db282cc27' }));
  console.log('E1 lease state:', st.state, 'expires:', st.expires_at);
});" 2>&1 | tail -3
node /root/i637/describe-absent.mjs i-t4n17ushyfcefjza9u9i
`, 120);
console.log(r.out);
ev("e1check", { exit: r.exit });
