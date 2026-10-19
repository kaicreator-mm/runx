// S3 peer-binding E3 client: connects to the Gateway auth UNIX socket,
// sends one AuthorizedKeysCommand request, records pid + raw reply.
// argv: <socketPath> <outFile> <account> <keyBlobBase64>
import { createConnection } from "node:net";
import { writeFileSync } from "node:fs";

const [socketPath, outFile, account, keyBlob] = process.argv.slice(2);
const conn = createConnection(socketPath);
let buffer = "";
conn.setTimeout(8000, () => finish());
conn.on("connect", () => conn.write(JSON.stringify({
  account, keyType: "ssh-ed25519", keyBlob,
}) + "\n"));
conn.on("data", chunk => { buffer += chunk.toString("utf8"); });
conn.on("end", () => finish());
conn.on("error", () => finish());
let done = false;
function finish() {
  if (done) return;
  done = true;
  writeFileSync(outFile, JSON.stringify({ pid: process.pid, reply: buffer }));
  conn.destroy();
  process.exit(0);
}
