// Diagnose HttpWoodpeckerClient parsing against the LIVE server.
// Usage: WP_TOKEN=xxx node tmp-diag.mjs
const base = "http://localhost:8000";
const H = { Authorization: `Bearer ${process.env.WP_TOKEN}` };

const mod = await import("/root/runx/packages/woodpecker/src/client.ts");

for (const [label, path, parserName] of [
  ["queue", "/api/queue/info", "parseQueueInfo"],
  ["agents", "/api/agents", null],
]) {
  const r = await fetch(base + path, { headers: H });
  const raw = await r.json();
  console.log(`== ${label} HTTP ${r.status} raw:`, JSON.stringify(raw).slice(0, 300));
  const fn = parserName ? mod[parserName] : null;
  if (fn) {
    try {
      console.log(`   parsed:`, JSON.stringify(fn(raw)));
    } catch (e) {
      console.log(`   PARSE FAIL:`, String(e.message).slice(0, 500));
    }
  }
}

// full client path (what the scaler uses)
const client = new mod.HttpWoodpeckerClient(base, process.env.WP_TOKEN);
try {
  console.log("client.getQueueInfo():", JSON.stringify(await client.getQueueInfo()));
} catch (e) {
  console.log("client.getQueueInfo FAIL:", String(e.message).slice(0, 400));
}
try {
  console.log("client.listAgents():", JSON.stringify(await client.listAgents()).slice(0, 300));
} catch (e) {
  console.log("client.listAgents FAIL:", String(e.message).slice(0, 400));
}
console.log("exports with parse/agent:", Object.keys(mod).filter((k) => /parse|agent/i.test(k)).join(", "));
