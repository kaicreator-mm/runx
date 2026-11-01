import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
execFileSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm",
  ["exec", "tsc", "-p", join(root, "tsconfig.build.json")], { stdio: "inherit", cwd: root });
cpSync(join(root, "public", "index.html"), join(dist, "index.html"));
cpSync(join(root, "public", "app.css"), join(dist, "app.css"));
