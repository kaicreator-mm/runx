import { cpCmd, ev } from "./aliyun.mjs";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// start serve (loops), wait past expiry+grace+slack, then judge
const start = await cpCmd(`systemctl stop i637-mcp 2>/dev/null; sleep 1; systemd-run --unit=i637-serve --property=EnvironmentFile=/root/i637.env -p WorkingDirectory=/opt/runx637 /usr/local/bin/node --experimental-transform-types packages/cli/src/main.ts serve --config /opt/runx637/ecf637.config.json && sleep 5 && systemctl is-active i637-serve`, 60);
console.log(start.out.trim());
ev("e1_serve_started", { at: new Date().toISOString() });
// expiry 12:29:52Z + grace 120s + sweep interval slack; poll every 60s up to 30 min
let verdict = null;
for (let i = 0; i < 30; i++) {
  await sleep(60_000);
  const c = await cpCmd(`node /root/i637/describe-absent.mjs i-t4n17ushyfcefjza9u9i; journalctl -u i637-serve --since "-2 min" --no-pager 2>/dev/null | grep -ci sweep || true`, 45);
  const out = c.out.trim();
  if (out.startsWith("ABSENT")) { verdict = { reclaimed_at_check: i + 1, provider: "ABSENT" }; break; }
}
// final lease state via a brief MCP restart (serve holds the store)
await cpCmd(`systemctl stop i637-serve 2>/dev/null; sleep 2; systemd-run --unit=i637-mcp --property=EnvironmentFile=/root/i637.env -p WorkingDirectory=/opt/runx637 -p Restart=on-failure -p RestartSec=3 /usr/local/bin/node --experimental-transform-types packages/cli/src/main.ts mcp --config /opt/runx637/ecf637.config.json --port 18789 && sleep 6`, 60);
const st = await cpCmd(`cd /root/i637 && /usr/local/bin/node -e "
import('./mcp637.mjs').then(async (m) => {
  const st = m.payload(await m.call('worker_status', { lease_id: 'lease-e843f92d-5659-4f7b-8383-7a7db282cc27' }));
  console.log('FINAL_LEASE_STATE=' + st.state);
});" 2>&1 | tail -1`, 90);
ev("e1_sweeper_final", { provider: verdict?.provider ?? "still_present_then_final_probe", lease: st.out.trim() });
console.log(JSON.stringify({ verdict, lease: st.out.trim() }));
