/**
 * SEP04-C (#730) — identity screens on the single Admin-Web: typed same-origin
 * identity APIs, backend-driven form schemas, /account deep link, and no
 * second authority (no SSR form actions; the browser never owns validation).
 */
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

describe("SEP04-C identity flows on the single Admin-Web (#730)", () => {
  it("exposes typed same-origin identity methods only", () => {
    const api = read("../src/api.ts");
    expect(api).toContain('"/api/v2/admin/users"');
    expect(api).toContain('"/api/v2/admin/identity/forms"');
    expect(api).toContain('"/api/v2/admin/account/password"');
    expect(api).toContain('"user-status-json-v1"');
    expect(api).toContain("setUserStatus:");
    expect(api).toContain("resetUserPassword:");
    expect(api).toContain("changeOwnPassword:");
    expect(api).toContain("identityForms:");
    // Identity feed types stay typed (no `any` escapes).
    expect(api).toContain("interface IdentityForms");
    expect(api).toContain("interface UsersFeed");
  });
  it("wires /users and /account screens through the typed host seam", () => {
    const main = read("../src/main.ts");
    const types = read("../src/screens/identity/types.ts");
    expect(main).toContain('"/users": "用户管理"');
    expect(main).toContain('"/account": "我的账号"');
    expect(main).toContain("identityUsers(main,identityHost)");
    expect(main).toContain("identityAccount(main,identityHost)");
    expect(main).toContain("api.setUserStatus");
    expect(main).toContain("api.resetUserPassword");
    expect(main).toContain("api.changeOwnPassword");
    // The seam is type-only: erased at build time, so the standalone server
    // keeps serving exactly the flat top-level module set.
    expect(main).toContain('import type { IdentityScreenHost } from "./screens/identity/types.js"');
    expect(types).toContain("interface IdentityScreenHost");
    // No SSR/second-authority form actions in the identity screens.
    expect(main).not.toContain('action="/users/');
    expect(main).not.toContain('action="/account');
  });
  it("serves the /account static deep link", () => {
    const serve = read("../scripts/serve.mjs");
    const deepLinkAllowlist = /(\[[^\]]*\])\.includes\(url\.pathname\)/.exec(serve);
    expect(deepLinkAllowlist).not.toBeNull();
    expect(JSON.parse(deepLinkAllowlist![1]!)).toEqual(expect.arrayContaining(["/account"]));
  });
});
