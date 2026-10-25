/**
 * SSH S2 — local, filesystem-permissioned OpenSSH authorization IPC.
 *
 * The operator starts one bridge beside the trusted CP (same Linux host);
 * the unprivileged OpenSSH AuthorizedKeysCommand helper queries it over
 * a UNIX socket. This is NOT a remote CP protocol or a general tunnel.
 * No secret/private key is serialized, and every request rechecks the CP.
 */
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { createV06SshAuthorizedKeysAdapter, parseV06GatewayEd25519Key } from "./v06-ssh-authorized-keys.ts";

const MAX_BYTES = 1024;
const DEADLINE_MS = 1500;
type Request = { account: string; keyType: string; keyBlob: string };
type AuthAdapter = ReturnType<typeof createV06SshAuthorizedKeysAdapter>;

function safeSocketPath(socketPath: string): string {
  if (!isAbsolute(socketPath) || socketPath.includes("..") ||
      /[\r\n\x00]/.test(socketPath) || socketPath.length > 160)
    throw new Error("unsafe Gateway UNIX socket path");
  const parent = lstatSync(dirname(socketPath));
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
      (parent.mode & 0o002) !== 0)
    throw new Error("Gateway UNIX socket directory not protected");
  try {
    lstatSync(socketPath);
    throw new Error("existing socket path cannot be overwritten");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return socketPath;
}
function decodeRequest(raw: string): Request | null {
  try {
    const decoded: unknown = JSON.parse(raw);
    if (decoded == null || Array.isArray(decoded) || typeof decoded !== "object") return null;
    const v = decoded as Record<string, unknown>;
    if (Object.keys(v).sort().join(",") !== "account,keyBlob,keyType" ||
        typeof v.account !== "string" || typeof v.keyType !== "string" ||
        typeof v.keyBlob !== "string" || v.account.length > 64)
      return null;
    if (parseV06GatewayEd25519Key(v.keyType, v.keyBlob) == null) return null;
    return { account: v.account, keyType: v.keyType, keyBlob: v.keyBlob };
  } catch { return null; }
}
/** Bound single-request UNIX socket server. The operator must configure a
 * dedicated private parent directory + lookup-account group membership.
 * It is never opened automatically by ecf serve or an HTTP command.
 */
export function createV06SshGatewayAuthSocket(input: {
  socketPath: string;
  /** Legacy admission only: no S3 active-session protection, not release qualified. */
  authorizedKeys?: AuthAdapter["authorizedKeys"];
  /** S3 mode: derive authenticated peer OS identity from the LIVE UDS Socket
   * through a protected native SO_PEERCRED binding; never JSON session fields. */
  authorizedKeysForPeer?: (
    peer: Socket,
    request: { requestedAccount: string; keyType: string; keyBlobBase64: string },
  ) => Promise<string>;
  timeoutMs?: number;
}) {
  if ((input.authorizedKeys == null) === (input.authorizedKeysForPeer == null)) {
    throw new Error("exactly one Gateway key authorization mode is required");
  }
  const socketPath = safeSocketPath(input.socketPath);
  const timeout = Math.min(Math.max(input.timeoutMs ?? DEADLINE_MS, 100), 5000);
  let listening = false;
  const server: Server = createServer((peer: Socket) => {
    let raw = "";
    let answered = false;
    const reply = (text: string): void => {
      if (answered) return;
      answered = true;
      peer.end(text);
    };
    peer.setTimeout(timeout, () => reply(""));
    peer.on("error", () => peer.destroy());
    peer.on("data", (chunk: Buffer) => {
      if (answered) return;
      raw += chunk.toString("utf8");
      if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) { reply(""); return; }
      if (!raw.includes("\n")) return;
      if (raw.indexOf("\n") !== raw.length - 1) { reply(""); return; }
      const parsed = decodeRequest(raw.slice(0, -1));
      if (parsed == null) { reply(""); return; }
      const request = {
        requestedAccount: parsed.account, keyType: parsed.keyType,
        keyBlobBase64: parsed.keyBlob,
      };
      const result = input.authorizedKeysForPeer != null
        ? input.authorizedKeysForPeer(peer, request)
        : input.authorizedKeys!(request);
      void result.then(value => reply(value), () => reply(""));
    });
  });
  return {
    async listen(): Promise<void> {
      if (listening) throw new Error("Gateway authentication socket already active");
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.removeListener("listening", onListen);
          reject(err);
        };
        const onListen = () => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListen);
        server.listen(socketPath);
      });
      // The *directory* prevents unauthorized socket placement and the
      // group-owned socket allows only the intended lookup account access.
      try { chmodSync(socketPath, 0o660); }
      catch (err) {
        await new Promise<void>(resolve => server.close(() => resolve()));
        throw err;
      }
      listening = true;
    },
    async close(): Promise<void> {
      if (!listening) return;
      listening = false;
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
/**
 * T07 startup reconciliation: prove-and-clean the authorization socket FILE
 * left behind by a dead previous Gateway process. Only an exact AF_UNIX
 * socket file whose listener is PROVABLY gone is removed:
 *   - missing path            => nothing to clean, ok;
 *   - live listener           => untouched, refused (false);
 *   - unprovable/timeout      => untouched, refused (false);
 *   - any non-socket file     => never deleted (typed error);
 *   - dead socket file        => unlinked, ok (true).
 * A restart must never leave a stale socket wedging admission, and must
 * never delete an active or foreign filesystem entry.
 */
export async function removeStaleV06GatewayAuthSocket(input: {
  socketPath: string;
  probeTimeoutMs?: number;
}): Promise<boolean> {
  if (!isAbsolute(input.socketPath) || input.socketPath.includes("..") ||
      /[\r\n\x00]/.test(input.socketPath) || input.socketPath.length > 160) {
    throw new Error("unsafe Gateway UNIX socket path");
  }
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(input.socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw err;
  }
  if (!stats.isSocket()) {
    throw new Error("refusing to remove non-socket path at the Gateway intake");
  }
  const live = await new Promise<boolean>(resolve => {
    const probe = createConnection(input.socketPath);
    const timeout = setTimeout(() => {
      probe.destroy();
      resolve(true); // unprovable: treat as live, fail closed
    }, Math.min(Math.max(input.probeTimeoutMs ?? 750, 100), 5000));
    probe.once("connect", () => {
      clearTimeout(timeout);
      probe.destroy();
      resolve(true);
    });
    probe.once("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timeout);
      // NOT every probe error proves death. Only positively-dead verdicts
      // may authorize unlink: ECONNREFUSED (socket file present, no
      // listener) or ENOENT (the file raced away mid-probe; the identity
      // recheck below re-verifies the path). EACCES/EPERM (a live listener
      // whose socket denies this user — e.g. mode 000 under another
      // account) and every other ambiguous error fail closed: the socket
      // is left untouched.
      resolve(err.code !== "ECONNREFUSED" && err.code !== "ENOENT");
    });
  });
  if (live) return false;
  // Identity recheck immediately before the destructive step: the dead
  // verdict above belongs to the file we lstat'ed. If the path now refers
  // to a different inode (a replacement listener bound between the probe
  // and this unlink) or is no longer a socket, a foreign or live entry
  // must never be deleted.
  let now: ReturnType<typeof lstatSync>;
  try {
    now = lstatSync(input.socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true; // raced away on its own
    throw err;
  }
  if (!now.isSocket() || now.dev !== stats.dev || now.ino !== stats.ino) {
    return false;
  }
  try {
    unlinkSync(input.socketPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw err;
  }
}

/** Called only by the protected AuthorizedKeysCommand helper. Do not use
 * bearer credentials, HTTP, arbitrary user-supplied destination or shell.
 */
export async function queryV06SshAuthorizedKeys(input: {
  socketPath: string; requestedAccount: string;
  keyType: string; keyBlobBase64: string; timeoutMs?: number;
}): Promise<string> {
  if (parseV06GatewayEd25519Key(input.keyType, input.keyBlobBase64) == null ||
      !/^[a-z_][a-z0-9_-]{0,31}$/.test(input.requestedAccount) ||
      !isAbsolute(input.socketPath) || input.socketPath.includes(".."))
    return "";
  const timeout = Math.min(Math.max(input.timeoutMs ?? DEADLINE_MS, 100), 5000);
  return new Promise<string>(resolve => {
    const conn = createConnection(input.socketPath);
    let returned = false;
    let buffer = "";
    const done = (s: string) => {
      if (returned) return;
      returned = true;
      conn.destroy();
      resolve(s);
    };
    conn.setTimeout(timeout, () => done(""));
    conn.on("connect", () => conn.write(JSON.stringify({
      account: input.requestedAccount,
      keyType: input.keyType,
      keyBlob: input.keyBlobBase64,
    }) + "\n"));
    conn.on("error", () => done(""));
    conn.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer, "utf8") > MAX_BYTES) done("");
    });
    conn.on("end", () => {
      // Raw keyline protocol: either EXACTLY one short line or zero.
      done(/^restrict,port-forwarding,permitopen="(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}):22",expiry-time="\d{14}Z" ssh-ed25519 [A-Za-z0-9+/]{68}\n$/.test(buffer)
        ? buffer : "");
    });
  });
}
