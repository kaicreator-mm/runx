/**
 * SSH S2 OpenSSH AuthorizedKeysCommand adapter.
 *
 * sshd supplies the raw authenticating key as %t (key type), %k (base64
 * public-key wire blob), and %u (local account). A root-owned executable
 * must call this function with a trusted CP grant reader. It never takes an
 * untrusted target IP, shell command, client boolean or private key.
 */
import { createHash } from "node:crypto";
import { V06SshAccessGrantSchema } from "@ecf/contracts";
import type { V06SshAccessGrant } from "@ecf/contracts";

export function parseV06GatewayEd25519Key(rawType: string, encoded: string):
  { fingerprint: string; publicKey: string } | null {
  if (rawType !== "ssh-ed25519" ||
      !/^[A-Za-z0-9+/]{68}$/.test(encoded)) return null;
  let blob: Buffer;
  try { blob = Buffer.from(encoded, "base64"); } catch { return null; }
  if (blob.length !== 51 || blob.readUInt32BE(0) !== 11 ||
      blob.toString("ascii", 4, 15) !== "ssh-ed25519" ||
      blob.readUInt32BE(15) !== 32 ||
      blob.toString("base64").replace(/=+$/, "") !== encoded) return null;
  return {
    fingerprint: "SHA256:" + createHash("sha256").update(blob)
      .digest("base64").replace(/=+$/, ""),
    publicKey: rawType + " " + encoded,
  };
}
export function renderV06SshdAuthorizedKey(input: {
  grant: unknown;
  publicKey: string;
  fingerprint: string;
  now: string;
}): string | null {
  const parsed = V06SshAccessGrantSchema.safeParse(input.grant);
  if (!parsed.success) return null;
  const grant = parsed.data;
  const at = Date.parse(input.now);
  if (grant.state !== "ACTIVE" || !Number.isFinite(at) ||
      at < Date.parse(grant.issued_at) ||
      at >= Date.parse(grant.expires_at) ||
      grant.client_gateway_key_fingerprint !== input.fingerprint) return null;
  const expiry = new Date(grant.expires_at).toISOString()
    .replace(/[-:T]/g, "").replace(/\.\d{3}Z$/, "Z");
  return [
    "restrict",
    "port-forwarding",
    'permitopen="' + grant.target_private_ip + ':22"',
    'expiry-time="' + expiry + '"',
  ].join(",") + " " + input.publicKey + "\n";
}
export function createV06SshAuthorizedKeysAdapter(ports: {
  /** The only account accepted by the dedicated Gateway sshd listener. */
  gatewayAccount: string;
  now: () => string;
  /** CP must freshly validate principal + owner/Lease/epoch on each call. */
  admitGatewayKey: (fingerprint: string) => Promise<
    { state: "ADMITTED"; grant: V06SshAccessGrant } |
    { state: "DENIED" | "UNAVAILABLE"; reason: string }
  >;
}) {
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(ports.gatewayAccount)) {
    throw new Error("invalid dedicated SSH Gateway account");
  }
  return {
    /** Empty output means sshd must refuse. Do not log keys, bearer or grants. */
    async authorizedKeys(input: {
      requestedAccount: string; keyType: string; keyBlobBase64: string;
    }): Promise<string> {
      if (input.requestedAccount !== ports.gatewayAccount) return "";
      const key = parseV06GatewayEd25519Key(input.keyType, input.keyBlobBase64);
      if (key == null) return "";
      try {
        const decision = await ports.admitGatewayKey(key.fingerprint);
        if (decision.state !== "ADMITTED") return "";
        return renderV06SshdAuthorizedKey({
          grant: decision.grant, publicKey: key.publicKey,
          fingerprint: key.fingerprint, now: ports.now(),
        }) ?? "";
      } catch { return ""; }
    },
  };
}
