/**
 * OpenSSH AuthorizedKeysCommand process entrypoint.
 * An operator-owned executable invokes this pinned Node24 file using:
 *    <socket> %u %t %k
 * stdout: zero or one authorized_keys line; errors must NOT leak secrets.
 */
import { pathToFileURL } from "node:url";
import { queryV06SshAuthorizedKeys } from "./v06-ssh-gateway-ipc.ts";

export async function runV06SshAuthorizedKeysCommand(input: {
  args: readonly string[];
  write: (content: string) => void;
}): Promise<number> {
  if (input.args.length !== 4) return 0;
  const [socketPath, requestedAccount, keyType, keyBlobBase64] = input.args;
  if (socketPath == null || requestedAccount == null ||
      keyType == null || keyBlobBase64 == null) return 0;
  try {
    const line = await queryV06SshAuthorizedKeys({
      socketPath, requestedAccount, keyType, keyBlobBase64,
    });
    if (line !== "") input.write(line);
  } catch { /* no key line == fail closed */ }
  return 0;
}

if (process.argv[1] != null &&
    import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runV06SshAuthorizedKeysCommand({
    args: process.argv.slice(2),
    write: text => process.stdout.write(text),
  }).then(code => { process.exitCode = code; },
          () => { process.exitCode = 0; });
}
