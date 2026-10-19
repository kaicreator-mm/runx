/**
 * S3 — require an OS-verified UNIX peer → systemd SSH connection identity
 * BEFORE returning an OpenSSH authorized_keys line.
 *
 * A plain client-provided unit/PID/session string is NEVER accepted.
 * verifyUnixPeer MUST read authenticated Linux peer credentials (SO_PEERCRED
 * or equivalent native host adapter) and resolve the kernel cgroup and
 * systemd InvocationID for that exact peer PID. Node's normal net.Socket
 * does NOT establish such credentials by itself. Without this protected
 * host adapter production must not enable bound SSH access.
 */
import type { Socket } from "node:net";
import type { V06SshAccessGrant } from "@ecf/contracts";
import type { V06SshSystemdSession } from "./v06-ssh-session-fencing.ts";
import { parseV06GatewayEd25519Key, renderV06SshdAuthorizedKey } from "./v06-ssh-authorized-keys.ts";

type GrantReply =
  | { state: "ADMITTED"; grant: V06SshAccessGrant }
  | { state: "DENIED" | "UNAVAILABLE"; reason: string };
type BoundReply =
  | { state: "BOUND"; unit: string; grant_id: string }
  | { state: "DENIED" | "UNAVAILABLE"; reason: string };

export function createV06PeerBoundSshAuthorizedKeys(input: {
  gatewayAccount: string;
  /** Critical trusted native binding, NOT a client JSON field or systemctl by guessed PID. */
  verifyUnixPeer: (peer: Socket) => Promise<V06SshSystemdSession | null>;
  admitGatewayKey: (fingerprint: string) => Promise<GrantReply>;
  /** Trusted S3 fencer checks live Grant and OS InvocationID again. */
  bindSession: (grant: V06SshAccessGrant, session: V06SshSystemdSession) => Promise<BoundReply>;
  now: () => string;
}) {
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(input.gatewayAccount)) {
    throw new Error("invalid dedicated Gateway login account");
  }
  if (typeof input.verifyUnixPeer !== "function" || typeof input.bindSession !== "function") {
    throw new Error("authenticated UNIX peer and session fencer are required");
  }
  return {
    async authorizedKeysForPeer(peer: Socket, request: {
      requestedAccount: string; keyType: string; keyBlobBase64: string;
    }): Promise<string> {
      if (request.requestedAccount !== input.gatewayAccount) return "";
      const parsed = parseV06GatewayEd25519Key(request.keyType, request.keyBlobBase64);
      if (parsed == null) return "";
      try {
        const session = await input.verifyUnixPeer(peer);
        if (session == null) return "";
        const grantReply = await input.admitGatewayKey(parsed.fingerprint);
        if (grantReply.state !== "ADMITTED") return "";
        const bound = await input.bindSession(grantReply.grant, session);
        if (bound.state !== "BOUND" || bound.grant_id !== grantReply.grant.grant_id ||
            bound.unit !== session.unit) return "";
        // Binding alone is not a re-authorization of an expired Grant.
        return renderV06SshdAuthorizedKey({
          grant: grantReply.grant, publicKey: parsed.publicKey,
          fingerprint: parsed.fingerprint, now: input.now(),
        }) ?? "";
      } catch {
        return "";
      }
    },
  };
}
