/**
 * M05 Worker SSH trust path — runtime OpenSSH host public-key reader.
 *
 * Reads ONLY the OpenSSH Ed25519 PUBLIC host key file (`*.pub`); the private
 * host key bytes are never opened, read, logged or transmitted. The value is
 * reported over the existing Bearer/lease/epoch-fenced heartbeat and the
 * control plane binds it to the authenticated agent/lease/epoch. A missing,
 * unreadable or malformed key returns null — the heartbeat then omits the
 * field and Worker SSH info fails closed at the control plane.
 */
import { readFile } from "node:fs/promises";
import { parseSshEd25519PublicKey } from "@ecf/contracts";

/** Default runtime sshd location on the supported worker images. */
export const DEFAULT_SSH_HOST_KEY_PUBLIC_PATH = "/etc/ssh/ssh_host_ed25519_key.pub";

/** Normalize one public-key file body to the strict heartbeat field value. */
export function parseSshHostKeyPublicFile(body: string): string | null {
  // One key per file; tolerate a single trailing newline and nothing else.
  const parsed = parseSshEd25519PublicKey(body.trim());
  return parsed === null ? null : `${parsed.type} ${parsed.base64}`;
}

export interface SshHostKeyReader {
  /** Current runtime Ed25519 public host key, or null when unavailable. */
  read(): Promise<string | null>;
}

export function createSshHostKeyReader(input: {
  /** Absolute public-key path override (tests/alternative sshd layouts). */
  path?: string;
} = {}): SshHostKeyReader {
  const path = input.path ?? DEFAULT_SSH_HOST_KEY_PUBLIC_PATH;
  return {
    async read(): Promise<string | null> {
      let body: string;
      try {
        body = await readFile(path, "utf8");
      } catch {
        // Missing/unreadable (permissions, no sshd on this host) — the honest
        // "cannot prove a runtime host key" answer; never a guessed key.
        return null;
      }
      return parseSshHostKeyPublicFile(body);
    },
  };
}
