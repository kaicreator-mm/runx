import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const dist = join(root, "dist");
const compiler = join(workspace, "node_modules", "typescript", "bin", "tsc");

// Use the workspace-locked TypeScript install, not a global pnpm shim that
// may be absent from non-root Woodpecker or Windows PATH environments.
if (!existsSync(compiler)) {
  throw new Error("Workspace TypeScript is missing; run frozen-lockfile install first");
}
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
execFileSync(process.execPath,
  [compiler, "-p", join(root, "tsconfig.build.json")],
  { stdio: "inherit", cwd: workspace });
cpSync(join(root, "public", "index.html"), join(dist, "index.html"));
cpSync(join(root, "public", "app.css"), join(dist, "app.css"));
