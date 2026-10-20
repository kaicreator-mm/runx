import { defineConfig } from "vitest/config";
import { packageTestDefaults } from "../../vitest.shared.ts";

/** Opt-in CQ00 tool tests. This deliberately does not modify root CI projects. */
export default defineConfig({
  root: process.cwd(),
  test: {
    ...packageTestDefaults,
    include: ["scripts/quality/**/*.test.ts"],
    testTimeout: 120_000,
  },
});
