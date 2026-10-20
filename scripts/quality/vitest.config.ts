import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageTestDefaults } from "../../vitest.shared.ts";

// Root scripts are outside individual packages and have no @ecf/* dependency
// entries in root package.json. Explicit source aliases prevent reliance on a
// non-declared hoisted pnpm workspace link. No package/lock edits.
const packages = new URL("../../packages/", import.meta.url);
const source = (name: string) =>
  fileURLToPath(new URL(name + "/src/index.ts", packages));

/** Opt-in CQ00 tool tests, independent of root package-project discovery. */
export default defineConfig({
  root: fileURLToPath(new URL("../../", import.meta.url)),
  cacheDir: join(tmpdir(),"runx-cq00-vite-cache"),
  resolve: {
    alias: [
      { find: /^@ecf\/contracts$/, replacement: source("contracts") },
      { find: /^@ecf\/network$/, replacement: source("network") },
    ],
  },
  test: {
    ...packageTestDefaults,
    include: ["scripts/quality/**/*.test.ts"],
    testTimeout: 120_000,
  },
});
