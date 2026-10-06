// INT001 harness — the NET001-style host DNS fixture (dedicated /32 on lo).
// Copied from the bound pack's named reuse input
// verify/v0.4-compg/run-20261006-b1/harness/p3-tuple/p3-dns.mjs (which itself
// follows packages/node-agent/test/oci-gated-runtime.real-tuple.test.ts:76-105):
// answers A for probe.ecf.internal -> 198.51.100.10 on 10.220.53.1:53 so the
// job-netns resolver (gate resolverIps=[10.220.53.1]) proves readiness. Never
// the wildcard :53 (WSL dnsTunneling collision).
import dgram from "node:dgram";

const DNS_FIXTURE_IP = process.env.INT001_DNS_IP ?? "10.220.53.1";
const DNS_PROBE_NAME = process.env.INT001_DNS_NAME ?? "probe.ecf.internal";
const DNS_PROBE_A = process.env.INT001_DNS_A ?? "198.51.100.10";

function answerA(query, name, ip) {
  if (query.length < 12) return null;
  const id = query.subarray(0, 2);
  const qd = query.readUInt16BE(4);
  if (qd < 1) return null;
  let off = 12;
  const labels = [];
  while (off < query.length && query[off] !== 0) {
    const len = query[off];
    if (len > 63 || off + 1 + len > query.length) return null;
    labels.push(query.subarray(off + 1, off + 1 + len).toString("ascii"));
    off += 1 + len;
  }
  if (off + 5 > query.length) return null;
  const qEnd = off + 1 + 4;
  const qname = labels.join(".");
  const qtype = query.readUInt16BE(off + 1);
  const header = Buffer.alloc(12);
  id.copy(header, 0);
  header.writeUInt16BE(0x8180, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(qname === name ? 1 : 0, 6);
  const question = query.subarray(12, qEnd);
  const parts = [header, question];
  if (qname === name && (qtype === 1 || qtype === 255)) {
    const nameBuf = Buffer.concat([
      ...name.split(".").map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l, "ascii")])),
      Buffer.from([0]),
    ]);
    const rdata = Buffer.from(ip.split(".").map(Number));
    const rr = Buffer.alloc(10);
    rr.writeUInt16BE(1, 0); // type A
    rr.writeUInt16BE(1, 2); // class IN
    rr.writeUInt32BE(30, 4);
    rr.writeUInt16BE(4, 8);
    parts.push(Buffer.concat([nameBuf, rr, rdata]));
  }
  return Buffer.concat(parts);
}

const server = dgram.createSocket("udp4");
server.on("message", (msg, rinfo) => {
  const resp = answerA(msg, DNS_PROBE_NAME, DNS_PROBE_A);
  if (resp !== null) server.send(resp, rinfo.port, rinfo.address);
});
server.on("error", (err) => {
  console.error(JSON.stringify({ role: "dns", fatal: String(err) }));
  process.exit(1);
});
server.bind(53, DNS_FIXTURE_IP, () => {
  console.log(JSON.stringify({ role: "dns", listening: `${DNS_FIXTURE_IP}:53`, probe: { name: DNS_PROBE_NAME, a: DNS_PROBE_A } }));
});
process.on("SIGTERM", () => process.exit(0));
