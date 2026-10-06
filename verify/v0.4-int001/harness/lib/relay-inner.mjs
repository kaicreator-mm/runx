// INT001 harness — WSL side of the multiplexed wsl.exe stdio relay (see
// relay.mjs for the Windows side and the rationale). Speaks the framing
// protocol defined there: 1-byte type + 2-byte connection id + 4-byte payload
// length + payload, big-endian. Runs INSIDE WSL as ONE long-lived child of
// wsl.exe; every Windows-side TCP connection is demultiplexed to a real TCP
// socket on the WSL loopback. Transport machinery only.
import net from "node:net";

const [host, portArg] = process.argv.slice(2);
const port = Number(portArg);
if (!host || !Number.isInteger(port)) {
  process.stderr.write("usage: node relay-inner.mjs <host> <port>\n");
  process.exit(2);
}

const sockets = new Map();
let connSeq = 0;

const send = (type, connId, payload = Buffer.alloc(0)) => {
  const head = Buffer.alloc(7);
  head.writeUInt8(type.charCodeAt(0), 0);
  head.writeUInt16BE(connId, 1);
  head.writeUInt32BE(payload.length, 3);
  process.stdout.write(Buffer.concat([head, payload]));
};

process.stdout.on("error", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
process.stdin.on("end", () => {
  for (const s of sockets.values()) s.destroy();
  process.exit(0);
});

const DEBUG = process.env.INT001_RELAY_DEBUG === "1";
const dbg = (m) => { if (DEBUG) process.stderr.write(`[relay-inner] ${m}\n`); };
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  dbg(`stdin chunk ${chunk.length} bytes: ${chunk.toString("hex").slice(0, 32)}`);
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    if (buf.length < 7) return;
    const type = String.fromCharCode(buf.readUInt8(0));
    const connId = buf.readUInt16BE(1);
    const len = buf.readUInt32BE(3);
    if (buf.length < 7 + len) return;
    const payload = buf.subarray(7, 7 + len);
    buf = buf.subarray(7 + len);
    if (type === "O") {
      dbg(`opening conn=${connId} -> ${host}:${port} (typeof port: ${typeof port})`);
      const socket = net.connect({ host, port }, () => {
        dbg(`connected conn=${connId}`);
        send("A", connId);
      });
      socket.on("data", (d) => send("d", connId, d));
      socket.on("error", (err) => {
        dbg(`conn=${connId} socket-error: ${err.message}`);
        send("c", connId);
      });
      socket.on("close", () => {
        sockets.delete(connId);
        dbg(`conn=${connId} closed`);
        send("c", connId);
      });
      sockets.set(connId, socket);
    } else if (type === "D") {
      sockets.get(connId)?.write(payload);
    } else if (type === "C") {
      sockets.get(connId)?.end();
    }
  }
});

const heartbeat = setInterval(() => {
  // Keep the wsl.exe stdio pipes warm; also detects a dead Windows parent.
  send("H", 0);
}, 5000);
heartbeat.unref();
// Explicit stdin-readiness announcement: wsl.exe drops stdin bytes written
// before its stdin relay is fully plumbed (verified on this host - even the
// stderr 'up' line arrives before the stdin path is live). The Windows side
// gates its first write on THIS frame, sent well after our own startup.
setTimeout(() => send("R", 0), 1500);
process.on("SIGTERM", () => process.exit(0));
process.on("exit", () => {
  for (const s of sockets.values()) s.destroy();
});
process.stderr.write(`relay-inner up target=${host}:${port} conn=${connSeq}\n`);
