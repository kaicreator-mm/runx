/**
 * v0.6-operator-https-e3 — private Cell workload worker (harness-owned).
 *
 * Two instances (A/B) bind a fixed address only (loopback in rehearsal; the
 * private VPC address of the Worker VM in the SG cell — the Worker has no
 * public IP and is reachable only from the Gateway over the private fabric).
 * Counting + tagging makes A/B distinguishable through the whole public path.
 * GET /stream produces a slow SSE stream for the stream-revocation oracle.
 *
 * Usage: node worker.js <tag> <port> [bindAddr]
 */
import { createServer } from "node:http";

const tag = process.argv[2] ?? "worker";
const port = Number(process.argv[3]);
const bindAddr = process.argv[4] ?? "127.0.0.1";
if (!Number.isInteger(port) || port < 1) throw new Error("worker needs a port");

let hits = 0;
const server = createServer((req, res) => {
  if (req.url === "/__hits") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ tag, hits }));
    return;
  }
  if (req.url === "/stream") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-worker": tag,
    });
    let seq = 0;
    const timer = setInterval(() => {
      seq += 1;
      try { res.write(`data: {"tag":"${tag}","seq":${seq}}\n\n`); }
      catch { clearInterval(timer); }
    }, 200);
    res.on("close", () => clearInterval(timer));
    return;
  }
  hits += 1;
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "x-worker": tag });
  res.end(`worker-response-${tag} hits=${hits}`);
});
server.listen(port, bindAddr, () => {
  process.stdout.write(`worker-${tag} listening ${bindAddr}:${port}\n`);
});
