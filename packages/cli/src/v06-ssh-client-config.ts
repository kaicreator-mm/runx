/**
 * SSH S2 — generate standard OpenSSH ProxyJump config with pinned host keys.
 *
 * Pure client artifact rendering. The grant MUST already have been issued by
 * the authoritative CP. This does NOT admit a session or generate a private
 * key, provision a Gateway, or claim real external SSH E3.
 */
import { createHash } from "node:crypto";
import { V06SshAccessGrantSchema } from "@ecf/contracts";

function token(value: string, name: string): string {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(value)) throw new Error("invalid SSH " + name);
  return value;
}
function path(value: string): string {
  // Portable OpenSSH client paths only; no CR/LF, %, spaces, quotes or
  // executable ProxyCommand syntax. Caller retains private key ownership.
  if (!/^~\/\.ssh\/[A-Za-z0-9_.\/-]{1,128}$/.test(value) ||
      value.includes("..")) throw new Error("unsafe SSH client file path");
  return value;
}
function hostname(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(value) ||
      value.includes("..") || value.endsWith(".")) {
    throw new Error("unsafe Gateway DNS/IP");
  }
  return value;
}
function pinnedHostKey(sshPublicKey: string, expectedFingerprint: string): string {
  const parts = sshPublicKey.split(" ");
  if (parts.length !== 2 || parts[0] !== "ssh-ed25519" ||
      !/^[A-Za-z0-9+/]{68}$/.test(parts[1] ?? "")) {
    throw new Error("invalid pinned ed25519 SSH host public key");
  }
  const blob = Buffer.from(parts[1]!, "base64");
  if (blob.length !== 51 || blob.readUInt32BE(0) !== 11 ||
      blob.toString("utf8", 4, 15) !== "ssh-ed25519" ||
      blob.readUInt32BE(15) !== 32 ||
      blob.toString("base64").replace(/=+$/, "") !== parts[1]!) {
    throw new Error("malformed SSH ed25519 public-key blob");
  }
  const fingerprint = "SHA256:" +
    createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  if (fingerprint !== expectedFingerprint) throw new Error("SSH host key not pinned to grant");
  return sshPublicKey;
}

export interface V06SshClientProfile {
  grant: unknown;
  /** Operator-advertised public Gateway DNS / IPv4, NOT instance address. */
  gatewayHostname: string;
  gatewayUsername: string;
  instanceUsername: string;
  /** The user's local pre-existing keys. No private key material is read. */
  gatewayIdentityFile: string;
  instanceIdentityFile: string;
  knownHostsFile: string;
  gatewayHostPublicKey: string;
  instanceHostPublicKey: string;
  now: string;
}
export function renderV06SshClientProfile(input: V06SshClientProfile): {
  config: string;
  knownHosts: string;
  sshHost: string;
} {
  const grant = V06SshAccessGrantSchema.parse(input.grant);
  if (grant.state !== "ACTIVE" || !Number.isFinite(Date.parse(input.now)) ||
      Date.parse(input.now) < Date.parse(grant.issued_at) ||
      Date.parse(input.now) >= Date.parse(grant.expires_at)) {
    throw new Error("SSH Grant unavailable");
  }
  const gwAlias = "runx-gw-" + token(grant.gateway_id, "gateway ID");
  const instanceAlias = "runx-instance-" + token(grant.instance_id, "instance ID");
  if (gwAlias === instanceAlias) throw new Error("SSH alias collision");
  const gwHost = hostname(input.gatewayHostname);
  const gatewayUser = token(input.gatewayUsername, "Gateway user");
  const instanceUser = token(input.instanceUsername, "instance user");
  const gatewayKey = path(input.gatewayIdentityFile);
  const instanceKey = path(input.instanceIdentityFile);
  const knownHostsPath = path(input.knownHostsFile);
  const gwHostKey = pinnedHostKey(input.gatewayHostPublicKey, grant.gateway_key_fingerprint);
  const instanceHostKey = pinnedHostKey(
    input.instanceHostPublicKey, grant.target_host_key_fingerprint,
  );
  const config = [
    "Host " + gwAlias,
    "  HostName " + gwHost,
    "  User " + gatewayUser,
    "  IdentityFile " + gatewayKey,
    "  IdentitiesOnly yes",
    "  StrictHostKeyChecking yes",
    "  UserKnownHostsFile " + knownHostsPath,
    "  HostKeyAlias " + gwAlias,
    "  ForwardAgent no",
    "  RequestTTY no",
    "",
    "Host " + instanceAlias,
    "  HostName " + grant.target_private_ip,
    "  User " + instanceUser,
    "  ProxyJump " + gwAlias,
    "  IdentityFile " + instanceKey,
    "  IdentitiesOnly yes",
    "  StrictHostKeyChecking yes",
    "  UserKnownHostsFile " + knownHostsPath,
    "  HostKeyAlias " + instanceAlias,
    "  ForwardAgent no",
    "",
  ].join("\n");
  return {
    config, sshHost: instanceAlias,
    knownHosts: [
      gwAlias + " " + gwHostKey,
      instanceAlias + " " + instanceHostKey,
      "",
    ].join("\n"),
  };
}
