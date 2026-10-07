// INT001 harness — playwright loader: playwright is an EXISTING devDependency
// of @ecf/admin (UX001 Q3-A binding; version recorded per-run in host.txt).
// No new dependency is introduced (Q7: playwright inherited). Browsers live
// in the user-level cache (%LOCALAPPDATA%/ms-playwright) — never the
// workspace/repo.
import { createRequire } from "node:module";
import path from "node:path";

const root = process.env.INT001_ROOT;
if (root == null || root === "") throw new Error("INT001_ROOT is required");
const requireFromAdmin = createRequire(path.join(root, "packages", "admin", "package.json"));
export const { chromium } = requireFromAdmin("playwright");
