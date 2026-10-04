import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createCheckpointCapture } from "../src/checkpoint-capture.ts";

describe("diag", () => {
  it("prints capture outcome for absolute and escaping links", async () => {
    const cases: Array<[string, string | null]> = [
      ["absolute", null],
      ["escape-rel", "../../../../etc/hostname"],
      ["dangling-safe", "var/missing.target"],
    ];
    for (const [name, target] of cases) {
      const root = await mkdtemp(path.join(tmpdir(), "chk002-diag-"));
      await writeFile(path.join(root, "f.txt"), "hello");
      const linkTarget = target ?? path.join(root, "f.txt");
      await symlink(linkTarget, path.join(root, "link"));
      const result = await createCheckpointCapture({}).capture(root);
      const summary = result.kind === "CAPTURED"
        ? "CAPTURED entries=" + result.facts.entry_count
        : `${result.kind} path=${JSON.stringify((result as { path?: string }).path)} detail=${JSON.stringify((result as { detail?: string }).detail)}`;
      console.log(`DIAG[${name}] ${summary}`);
    }
    expect(true).toBe(true);
  });
});
