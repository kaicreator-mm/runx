import { defineConfig } from "vitest/config";

import { packageTestDefaults } from "./vitest.shared.ts";

export default defineConfig({
  test: {
    projects: ["packages/*"],
    ...packageTestDefaults,
  },
});
