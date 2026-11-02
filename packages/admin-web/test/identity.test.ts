import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {describe,it,expect} from "vitest";
const root=fileURLToPath(new URL("../",import.meta.url));
describe("Identity forms on single Admin-Web",()=>{
  it("uses backend schema, same-origin API and an account deep link",()=>{
    const api=readFileSync(root+"src/api.ts","utf8");
    const main=readFileSync(root+"src/main.ts","utf8");
    const serve=readFileSync(root+"scripts/serve.mjs","utf8");
    expect(api).toContain('"/api/v2/admin/identity/forms"');
    expect(main).toContain("fields:reset.fields");
    expect(main).toContain("fields:forms.account.fields");
    expect(main).toContain("api.setUserStatus");
    expect(main).toContain("api.changeOwnPassword");
    expect(serve).toContain('"/account"');
    expect(main).not.toContain('action="/users/');
  });
});
