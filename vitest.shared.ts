import { defineProject } from "vitest/config";

/**
 * Shared test options inherited by every package project, both when the root
 * config resolves `projects: ["packages/*"]` and when Vitest runs from inside
 * a package cwd with that package's `vitest.config.ts` shim.
 */
export const packageTestDefaults = {
  testTimeout: 30_000,
} as const;

/**
 * Root-owned factory for per-package Vitest project configs. Each
 * `packages/<pkg>/vitest.config.ts` is a two-line shim over this so that
 * `vitest run --project @ecf/<pkg>` resolves a named project from the
 * package cwd without touching any package.json.
 */
export function definePackageProject(name: string) {
  return defineProject({
    test: {
      name,
      ...packageTestDefaults,
    },
  });
}
