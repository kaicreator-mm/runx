// q06t worker — request-counting server. Runs as a WSL host process bound to
// 127.0.0.1 ONLY (loopback = zero externally addressable surface; see driver
// ENV note on the host->bridge TCP breakage measured this VM boot). The log
// file (/root/q06t-workerN.log) is the authoritative hit counter (the
// retired-execution audit oracle).
const http = require("node:http");
const fs = require("node:fs");
const PORT = Number(process.env.Q06T_WORKER_PORT ?? 18081);
let hits = 0;
http.createServer((req, res) => {
  hits += 1;
  console.log(`worker-hit ${hits} ${req.method} ${req.url}`);
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("worker-response-v1\n");
}).listen(PORT, "127.0.0.1", () => {
  // self-reported pid: this WSL build's bash expands $! to EMPTY (measured,
  // events run4 note) — children own their pid files.
  if (process.env.Q06T_PID_FILE) fs.writeFileSync(process.env.Q06T_PID_FILE, String(process.pid));
  console.log(`q06t worker on 127.0.0.1:${PORT}`);
});
