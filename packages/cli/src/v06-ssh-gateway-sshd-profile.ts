/**
 * S2: hardened, dedicated OpenSSH Gateway sshd instance config.
 *
 * This is a render-only operator deployment artifact. No daemon is started
 * and no AuthorizedKeysCommand executable or live revocation is implied.
 */
function account(value: string): string {
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(value)) throw new Error("invalid SSH Gateway OS account");
  return value;
}
function absoluteFile(value: string): string {
  if (!/^\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/.test(value) ||
      value.includes("..")) throw new Error("invalid protected OpenSSH file path");
  return value;
}
export function renderV06SshGatewaySshdProfile(input: {
  /** Public *Gateway*, NEVER a Worker address. Default recommended 2222. */
  port: number;
  hostKeyPath: string;
  pidFilePath: string;
  /** Runx authorization binary installed root-owned, non-writable by others. */
  authorizedKeysCommandPath: string;
  /** Trusted local CP-Gateway UNIX socket path, not an HTTP/remote endpoint. */
  authSocketPath?: string;
  /** User for the keys lookup helper, never the gateway login user. */
  authorizedKeysCommandUser: string;
  gatewayLoginUser: string;
}): string {
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535)
    throw new Error("invalid Gateway SSH port");
  const hostKey = absoluteFile(input.hostKeyPath);
  const pidFile = absoluteFile(input.pidFilePath);
  const cmd = absoluteFile(input.authorizedKeysCommandPath);
  const sock = absoluteFile(input.authSocketPath ?? "/run/runx/ssh_auth.sock");
  const commandUser = account(input.authorizedKeysCommandUser);
  const loginUser = account(input.gatewayLoginUser);
  if (commandUser === loginUser || loginUser === "root" || commandUser === "root")
    throw new Error("dedicated lookup and login users must be separate non-root identities");
  return [
    "# runx v0.6 dedicated SSH Gateway — operator installs independently.",
    "# DO NOT merge into your admin sshd_config or expose a Worker IP.",
    "Port " + input.port,
    "AddressFamily inet",
    "ListenAddress 0.0.0.0",
    "HostKey " + hostKey,
    "PidFile " + pidFile,
    "PermitRootLogin no",
    "AllowUsers " + loginUser,
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "AuthenticationMethods publickey",
    "PubkeyAuthentication yes",
    "AuthorizedKeysFile none",
    "AuthorizedKeysCommand " + cmd + " " + sock + " %u %t %k",
    "AuthorizedKeysCommandUser " + commandUser,
    "AllowTcpForwarding local",
    // Do not add global PermitOpen: the per-key permitopen=IP:22 is dynamic.
    "# One-target PermitOpen comes from a CURRENT CP-signed authorized keyline.",
    "AllowStreamLocalForwarding no",
    "AllowAgentForwarding no",
    "X11Forwarding no",
    "PermitTTY no",
    "PermitTunnel no",
    "GatewayPorts no",
    "PermitUserEnvironment no",
    "HostbasedAuthentication no",
    "IgnoreRhosts yes",
    // Shell, exec and SFTP are forbidden, direct-tcpip remains functional.
    "MaxSessions 0",
    "MaxAuthTries 3",
    "MaxStartups 10:30:40",
    "ClientAliveInterval 30",
    "ClientAliveCountMax 2",
    "LogLevel VERBOSE",
    "",
  ].join("\n");
}
