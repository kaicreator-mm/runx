import { describe, expect, it } from "vitest";
import { renderV06SshGatewaySshdProfile } from "../src/v06-ssh-gateway-sshd-profile.ts";

const good = {
  port: 2222, hostKeyPath: "/etc/runx/ssh_gateway_ed25519_key",
  pidFilePath: "/run/runx_ssh_gateway.pid",
  authorizedKeysCommandPath: "/usr/local/libexec/runx_ssh_authorized_keys",
  authorizedKeysCommandUser: "runx_lookup",
  gatewayLoginUser: "runx_access",
};

describe("S2 dedicated OpenSSH Gateway hardening", () => {
  it("allows only restricted local TCP forwarding, never login/any-pkey fallback", () => {
    const config = renderV06SshGatewaySshdProfile(good);
    for (const line of [
      "Port 2222", "AllowTcpForwarding local", "AllowUsers runx_access",
      "AuthorizedKeysCommand /usr/local/libexec/runx_ssh_authorized_keys /run/runx/ssh_auth.sock %u %t %k",
      "AuthorizedKeysCommandUser runx_lookup", "AuthorizedKeysFile none",
      "AuthenticationMethods publickey", "PasswordAuthentication no",
      "KbdInteractiveAuthentication no", "PermitRootLogin no",
      "MaxSessions 0", "AllowAgentForwarding no", "X11Forwarding no",
      "PermitTTY no", "GatewayPorts no", "AllowStreamLocalForwarding no",
    ]) expect(config).toContain(line);
    expect(config).not.toMatch(/^PermitOpen /m);
    expect(config).not.toMatch(/DisableForwarding yes|AllowTcpForwarding yes|PasswordAuthentication yes|ForceCommand/);
  });
  it("refuses shell configuration injection, same users, bad ports and unsafe paths", () => {
    for (const change of [
      { gatewayLoginUser: "runx\nPermitRootLogin yes" },
      { authorizedKeysCommandUser: "runx_access" },
      { gatewayLoginUser: "root" },
      { authorizedKeysCommandPath: "/usr/bin/../bin/ssh" },
      { hostKeyPath: "/etc/ssh key" },
      { port: 65536 },
      { port: 0 },
    ]) expect(() => renderV06SshGatewaySshdProfile({ ...good, ...change })).toThrow();
  });
});
