// Q06P E3 — private Worker fixture (runs INSIDE the q06pnet docker bridge in
// WSL, zero published ports). Every received request is logged to stdout as
// "req <method> <url>" so `docker logs q06p-worker` is the hard hit counter
// used to prove retired executions are never invoked after epoch rollover.
import { createServer } from "node:http";
let hits = 0;
createServer((req, res) => {
  hits += 1;
  process.stdout.write(`req ${req.method} ${req.url} total=${hits}\n`);
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("worker-response-v1\n");
}).listen(8080, () => process.stdout.write(`q06p worker up on 8080\n`));
