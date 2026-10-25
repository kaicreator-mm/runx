// AC9 DNS readiness fixture. The production gate must prove its configured
// resolver from inside the job netns before the launcher is admitted.
import dgram from "node:dgram";

const DNS_FIXTURE_IP = "10.220.53.1";
const DNS_PROBE_NAME = "probe.ecf.internal";
const DNS_PROBE_A = "198.51.100.10";

function answerA(query) {
  if (query.length < 12 || query.readUInt16BE(4) < 1) return null;
  const id = query.subarray(0, 2);
  let off = 12;
  const labels = [];
  while (off < query.length && query[off] !== 0) {
    const len = query[off];
    if (len > 63 || off + 1 + len > query.length) return null;
    labels.push(query.subarray(off + 1, off + 1 + len).toString("ascii"));
    off += 1 + len;
  }
  if (off + 5 > query.length) return null;
  const qEnd = off + 5;
  const qname = labels.join(".");
  const qtype = query.readUInt16BE(off + 1);
  const header = Buffer.alloc(12);
  id.copy(header, 0);
  header.writeUInt16BE(0x8180, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(qname === DNS_PROBE_NAME ? 1 : 0, 6);
  const parts = [header, query.subarray(12, qEnd)];
  if (qname === DNS_PROBE_NAME && (qtype === 1 || qtype === 255)) {
    const name = Buffer.concat([
      ...DNS_PROBE_NAME.split(".").map((label) =>
        Buffer.concat([Buffer.from([label.length]), Buffer.from(label, "ascii")]),
      ),
      Buffer.from([0]),
    ]);
    const rdata = Buffer.from(DNS_PROBE_A.split(".").map(Number));
    const rr = Buffer.alloc(10);
    rr.writeUInt16BE(1, 0);
    rr.writeUInt16BE(1, 2);
    rr.writeUInt32BE(30, 4);
    rr.writeUInt16BE(4, 8);
    parts.push(Buffer.concat([name, rr, rdata]));
  }
  return Buffer.concat(parts);
}

const server = dgram.createSocket("udp4");
server.on("message", (query, peer) => {
  const response = answerA(query);
  if (response !== null) server.send(response, peer.port, peer.address);
});
server.on("error", (error) => {
  console.error(JSON.stringify({ role: "ac9-dns", fatal: String(error) }));
  process.exit(1);
});
server.bind(53, DNS_FIXTURE_IP, () => {
  console.log(JSON.stringify({
    role: "ac9-dns",
    listening: `${DNS_FIXTURE_IP}:53`,
    probe: { name: DNS_PROBE_NAME, a: DNS_PROBE_A },
  }));
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
