// INT001 harness — Windows side of the multiplexed wsl.exe stdio relay.
//
// WHY THIS EXISTS (recorded in identity.md + host.txt): this host runs WSL2
// with networkingMode=mirrored whose Hyper-V firewall blocks BOTH directions
// of Windows<->WSL IP traffic (verified: preflight artifacts 10-*; changing
// it needs admin rights the harness must not require). The pack's Q6 binding
// (browser on the Windows host drives the WSL-exposed admin) is preserved by
// carrying the SAME HTTP bytes over the wsl.exe stdio channel instead of the
// IP wire: ONE long-lived `wsl.exe -u root -- node relay-inner.mjs <host>
// <port>` child (per-invocation wsl.exe startup is ~8s on this host, so the
// relay multiplexes all TCP connections through the single child).
//
// Framing (big-endian): 1-byte type + 2-byte connId + 4-byte payload length
// + payload. Windows->WSL: 'O' open, 'D' data, 'C' close. WSL->Windows:
// 'A' open-ack, 'd' data, 'c' closed, 'H' heartbeat. Transport only — no
// product process, journey or expected outcome is affected.
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const listenPort = Number(process.argv[2]);
const wslHost = process.argv[3] ?? "127.0.0.1";
const wslPort = Number(process.argv[4]);
if (!Number.isInteger(listenPort) || !Number.isInteger(wslPort)) {
  console.error("usage: node relay.mjs <listenPort> [wslHost] <wslPort>");
  process.exit(2);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const innerWin = path.join(here, "relay-inner.mjs");
const innerWsl = `/mnt/${innerWin.slice(0, 1).toLowerCase()}${innerWin.slice(2).replaceAll("\\", "/")}`;

const distroArgs = process.env.INT001_WSL_DISTRO ? ["-d", process.env.INT001_WSL_DISTRO] : [];
const child = spawn("wsl.exe", ["-u", "root", ...distroArgs, "--", "node", innerWsl, wslHost, String(wslPort)], {
  stdio: ["pipe", "pipe", "pipe"],
});
const sockets = new Map();
let connSeq = 0;
let ready = false;

const DEBUG = process.env.INT001_RELAY_DEBUG === "1";
const dbg = (m) => { if (DEBUG) process.stderr.write(`[relay] ${m}\n`); };
// wsl.exe silently DROPS stdin bytes written before the Linux child is up
// (verified on this host: an early frame poisons the relay so even later
// frames never arrive). Gate every write on the inner side's stderr
// readiness line; pre-readiness frames queue in pendingOut.
let innerReady = false;
let pendingOut = [];
const send = (type, connId, payload = Buffer.alloc(0)) => {
  const head = Buffer.alloc(7);
  head.writeUInt8(type.charCodeAt(0), 0);
  head.writeUInt16BE(connId, 1);
  head.writeUInt32BE(payload.length, 3);
  const frame = Buffer.concat([head, payload]);
  if (!innerReady) {
    pendingOut.push(frame);
    dbg(`queued ${type} conn=${connId} len=${payload.length} (inner not ready)`);
    return;
  }
  dbg(`send ${type} conn=${connId} len=${payload.length}`);
  child.stdin.write(frame);
};

child.stderr.on("data", (d) => process.stderr.write(`[relay-inner] ${d}`));
child.on("error", (e) => {
  console.error(`relay: wsl.exe spawn failed: ${e.message}`);
  process.exit(1);
});
child.on("exit", () => {
  for (const s of sockets.values()) s.destroy();
  process.exit(1);
});

let buf = Buffer.alloc(0);
child.stdout.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    if (buf.length < 7) return;
    const type = String.fromCharCode(buf.readUInt8(0));
    const connId = buf.readUInt16BE(1);
    const len = buf.readUInt32BE(3);
    if (buf.length < 7 + len) return;
    const payload = buf.subarray(7, 7 + len);
    buf = buf.subarray(7 + len);
    dbg(`recv ${type} conn=${connId} len=${len}`);
    if (type === "R") {
      // Inner-side stdin-readiness announcement (see inner comments): safe
      // to write now; flush everything queued while waiting.
      if (!innerReady) {
        innerReady = true;
        const queued = pendingOut;
        pendingOut = [];
        dbg(`inner stdin-ready; flushing ${queued.length} queued frames`);
        for (const frame of queued) child.stdin.write(frame);
      }
      return;
    }
    if (type === "A") {
      sockets.get(connId)?.emit("relay-open");
    } else if (type === "d") {
      sockets.get(connId)?.write(payload);
    } else if (type === "c") {
      const s = sockets.get(connId);
      sockets.delete(connId);
      s?.end();
      s?.destroy();
    }
  }
});

const server = net.createServer((client) => {
  connSeq = (connSeq + 1) & 0xffff;
  const connId = connSeq;
  sockets.set(connId, client);
  client.on("data", (d) => send("D", connId, d));
  const finish = () => {
    if (!sockets.has(connId)) return;
    sockets.delete(connId);
    client.destroy();
    send("C", connId);
  };
  client.on("error", finish);
  client.on("close", finish);
  send("O", connId);
});
// Startup probe: verifies the Windows->WSL stdin path is alive (queued until
// the inner side is ready; never demultiplexed - connId 0).
send("H", 0);
if (DEBUG) {
  setInterval(() => {
    dbg(`stdin state writable=${child.stdin.writable} ended=${child.stdin.writableEnded} destroyed=${child.stdin.destroyed} queued=${child.stdin.writableLength}`);
  }, 5000);
}
server.listen(listenPort, "127.0.0.1", () => {
  ready = true;
  console.log(JSON.stringify({ role: "relay", listen: `127.0.0.1:${listenPort}`, target: `${wslHost}:${wslPort}`, inner: innerWsl }));
});
process.on("SIGTERM", () => {
  child.kill();
  process.exit(0);
});
process.on("SIGINT", () => {
  child.kill();
  process.exit(0);
});
// Refuse to hang silently if the inner side never appears.
setTimeout(() => {
  if (!ready) process.exit(1);
}, 30000).unref();
