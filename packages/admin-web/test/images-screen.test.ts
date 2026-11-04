import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read=(path:string):string=>readFileSync(new URL(path,import.meta.url),"utf8");

describe("Admin-Web image build and bake controls",()=>{
  it("uses tenant-filtered lease candidates and preserves the server-side build gate",()=>{
    const main=read("../src/main.ts");
    const resources=read("../src/screens/resources/screens.ts");
    const routes=read("../../admin/src/routes/images-routes.ts");
    expect(main).toContain("listResourceLeasesForImageBuild()");
    expect(main).toContain('form.action="/images/build"');
    expect(main).toContain('form.action="/images/bake-full"');
    expect(main).toContain("csrf(form)");
    expect(main).toContain("window.confirm(");
    expect(main).toContain("submit.disabled=true");
    expect(main).toContain("刷新镜像状态");
    expect(main).toContain("build.image_id??\"—\",build.error??\"—\"");
    expect(resources).toContain('resourceApi.leases()');
    expect(routes).toContain('requireRole("admin")');
    expect(routes).toContain('leaseTenant(l) === tenantFilter(auth)');
    expect(routes).toContain('runtime.nodeImages.buildFromInstance');
    expect(routes).toContain('runtime.nodeImages.bakeFull');
  });

  it("does not enable image mutations for viewers or when candidate evidence is unavailable",()=>{
    const main=read("../src/main.ts");
    expect(main).toContain('session?.principal.role!=="admin"||!hasWriteSession()');
    expect(main).toContain('当前租户的实例候选列表不可用；状态未知，已禁用构建操作。');
    expect(main).toContain('if(!feed.providers.length)');
    expect(main).toContain('item.real?item.name+"（真实云）":item.name+"（模拟）"');
    expect(main).toContain('selectedProvider?.real===false');
    expect(main).toContain('模拟厂商只运行模拟流程');
  });
});
