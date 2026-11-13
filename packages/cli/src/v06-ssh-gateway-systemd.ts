/**
 * SSH S2: operator-installed systemd socket-per-connection Gateway artifacts.
 *
 * Accept=yes and sshd -i put each incoming TCP connection under a distinct
 * systemd template service/cgroup. S3 must independently prove the grant ->
 * instance mapping and targeted revocation BEFORE claiming active-channel
 * enforcement. This is not a runtime, install script or network tunnel.
 */
function absoluteExecutable(value: string): string {
  if (!/^\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/.test(value) ||
      value.includes("..")) throw new Error("unsafe operator-owned absolute executable path");
  return value;
}
export function renderV06SshGatewaySystemd(input: {
  port: number;
  nodeExecutable: string;
  authEntrypoint: string;
  sshdExecutable: string;
  sshdConfig: string;
}): { authorizedKeysWrapper: string; socketUnit: string; serviceUnit: string } {
  if (!Number.isSafeInteger(input.port) || input.port < 1 || input.port > 65535)
    throw new Error("invalid public SSH Gateway listen port");
  const node = absoluteExecutable(input.nodeExecutable);
  const auth = absoluteExecutable(input.authEntrypoint);
  const sshd = absoluteExecutable(input.sshdExecutable);
  const config = absoluteExecutable(input.sshdConfig);
  const authorizedKeysWrapper = [
    "#!/bin/sh",
    "# Operator installs root-owned mode 0755; never write this through an",
    "# unauthenticated request or an untrusted provisioned instance.",
    "exec " + node + " " + auth + ' "$@"',
    "",
  ].join("\n");
  const socketUnit = [
    "[Unit]",
    "Description=runx Cell Gateway restricted SSH listener",
    "After=network.target",
    "",
    "[Socket]",
    "ListenStream=0.0.0.0:" + input.port,
    "Accept=yes",
    // systemd 255: Service= is valid ONLY with Accept=no. With Accept=yes,
    // runx-ssh.socket implicitly spawns runx-ssh@.service per connection.
    "NoDelay=true",
    "",
    "[Install]",
    "WantedBy=sockets.target",
    "",
  ].join("\n");
  const serviceUnit = [
    "[Unit]",
    "Description=runx Cell Gateway SSH connection %I",
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    // This sshd instance handles ONLY the accepted socket from systemd:
    // no public worker listener, no SSH protocol implemented by runx.
    "ExecStart=" + sshd + " -i -f " + config,
    "StandardInput=socket",
    "StandardOutput=inherit",
    "StandardError=journal",
    "KillMode=control-group",
    "TimeoutStopSec=5s",
    "Restart=no",
    "",
  ].join("\n");
  return { authorizedKeysWrapper, socketUnit, serviceUnit };
}
