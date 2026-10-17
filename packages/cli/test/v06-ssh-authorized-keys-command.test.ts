import { describe, expect, it } from "vitest";
import { runV06SshAuthorizedKeysCommand } from "../src/v06-ssh-authorized-keys-command.ts";

describe("SSH S2 AuthorizedKeysCommand executable argument shape", () => {
  it("prints nothing when arguments are missing or local CP socket is unavailable", async () => {
    const output: string[] = [];
    expect(await runV06SshAuthorizedKeysCommand({
      args: [], write: v => output.push(v),
    })).toBe(0);
    expect(await runV06SshAuthorizedKeysCommand({
      args: ["/run/runx/nonexistent.sock", "root", "ssh-rsa", "not-a-key"],
      write: v => output.push(v),
    })).toBe(0);
    expect(output).toEqual([]);
  });
});
