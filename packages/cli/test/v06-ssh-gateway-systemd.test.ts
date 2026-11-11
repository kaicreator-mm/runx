import { describe, expect, it } from "vitest";
import { renderV06SshGatewaySystemd } from "../src/v06-ssh-gateway-systemd.ts";

const input = {
  port: 2222, nodeExecutable: "/usr/bin/node",
  authEntrypoint: "/opt/runx/packages/cli/src/v06-ssh-authorized-keys-command.ts",
  sshdExecutable: "/usr/sbin/sshd",
  sshdConfig: "/etc/runx/ssh_gateway_sshd_config",
};
describe("S2 systemd-per-connection SSH Gateway install artefacts", () => {
  it("uses one isolated systemd unit per accepted SSH connection, no new SSH implementation", () => {
    const x = renderV06SshGatewaySystemd(input);
    expect(x.authorizedKeysWrapper).toContain('exec /usr/bin/node /opt/runx/packages/cli/src/v06-ssh-authorized-keys-command.ts "$@"');
    expect(x.socketUnit).toContain("Accept=yes");
    // systemd 255 forbids Service= with Accept=yes; runx-ssh.socket
    // activates runx-ssh@.service implicitly, per accepted connection.
    expect(x.socketUnit).not.toContain("Service=");
    expect(x.socketUnit).toContain("Accept=yes");
    expect(x.socketUnit).toContain("ListenStream=0.0.0.0:2222");
    expect(x.serviceUnit).toContain("ExecStart=/usr/sbin/sshd -i -f /etc/runx/ssh_gateway_sshd_config");
    expect(x.serviceUnit).toContain("StandardInput=socket");
    expect(x.serviceUnit).toContain("KillMode=control-group");
    expect(x.serviceUnit).not.toMatch(/Restart=always|KillMode=process/);
  });
  it("refuses shell/systemd injection in all paths and invalid ports", () => {
    for (const change of [
      { nodeExecutable: "/usr/bin/node;rm" },
      { authEntrypoint: "/opt/runx/../../etc/shadow" },
      { sshdConfig: "/etc/runx/a\nExecStart=/bin/false" },
      { sshdExecutable: "sshd" },
      { port: 0 }, { port: 65536 }, { port: 22.5 },
    ]) expect(() => renderV06SshGatewaySystemd({ ...input, ...change })).toThrow();
  });
});
