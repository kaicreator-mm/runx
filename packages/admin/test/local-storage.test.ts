/** CQ07A Linux fd-pinned bounded scanner: no unsafe traversal or fabricated totals. */
import { describe, expect, it, afterEach, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectLocalStorage } from "../src/inspection/local-storage.ts";
import { createReadStorageHandler } from "../src/routes/read-operations.ts";
import type { OperationsReadPorts } from "../src/routes/read-operations.ts";

const roots: string[] = [];
function root() {
  const result = mkdtempSync(join(tmpdir(), "runx-cq07a-"));
  roots.push(result);
  return result;
}
afterEach(() => {
  for (const item of roots.splice(0)) {
    try { chmodSync(item, 0o700); } catch { /* no-op */ }
    rmSync(item, { recursive: true, force: true });
  }
});

const linux = process.platform === "linux";
describe("CQ07A bounded asynchronous local storage scanner", () => {
  it("returns explicit UNAVAILABLE/null totals on absent or untrusted root", async () => {
    for (const bad of [null, "", "/does-not-exist-cq07a-root", "../relative"]) {
      const result = await inspectLocalStorage(bad);
      expect(result.state).toBe("unavailable");
      expect(result.totals).toBeNull();
      expect(result.errors).toBeGreaterThan(0);
    }
  });

  it.skipIf(!linux)("counts recognized files and jobs in trusted root, without inferring tenants", async () => {
    const dir = root();
    mkdirSync(join(dir,"jobs","job-1","artifacts"),{recursive:true});
    mkdirSync(join(dir,"jobs","job-1","logs"),{recursive:true});
    mkdirSync(join(dir,"evidence"),{recursive:true});
    writeFileSync(join(dir,"jobs","job-1","artifacts","data.txt"),"ABCD");
    writeFileSync(join(dir,"jobs","job-1","logs","out.txt"),"XY");
    writeFileSync(join(dir,"evidence","proof"),"Z");
    const result = await inspectLocalStorage(dir);
    expect(result.state).toBe("complete");
    expect(result.totals).toMatchObject({
      totalBytes:7,jobDirs:1,
      byKind:{artifacts:{files:1,bytes:4},logs:{files:1,bytes:2},evidence:{files:1,bytes:1}},
    });
  });

  it.skipIf(!linux)("rejects outside-root symbolic link with NOFOLLOW and no partial totals", async () => {
    const dir = root(), outside = root();
    mkdirSync(join(dir,"jobs","job-1"),{recursive:true});
    writeFileSync(join(outside,"external.txt"),"SECRET_OUTSIDE_ROOT");
    symlinkSync(outside,join(dir,"jobs","job-1","artifacts"),"dir");
    const result = await inspectLocalStorage(dir);
    expect(result.state).toBe("truncated");
    expect(result.totals).toBeNull();
    expect(result.errors).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain("SECRET_OUTSIDE_ROOT");
  });

  it.skipIf(!linux)("bounds entries and depth without claiming an authoritative partial zero", async () => {
    const dir=root();
    mkdirSync(join(dir,"jobs","job-1","artifacts","nested","deeper"),{recursive:true});
    for(let i=0;i<30;i++)writeFileSync(join(dir,"jobs","job-1","artifacts",`f-${i}`),"X");
    const entryLimited=await inspectLocalStorage(dir,{maxEntries:5,maxDepth:6,deadlineMs:10_000});
    expect(entryLimited.state).toBe("truncated");
    expect(entryLimited.totals).toBeNull();
    expect(entryLimited.scannedEntries).toBeLessThanOrEqual(5);
    const depthLimited=await inspectLocalStorage(dir,{maxEntries:100,maxDepth:2,deadlineMs:10_000});
    expect(depthLimited.state).toBe("truncated");
    expect(depthLimited.totals).toBeNull();
  });

  it.skipIf(!linux || process.getuid?.() === 0)("EACCES root is unavailable, not empty-success",async()=>{
    const dir=root();
    chmodSync(dir,0o000);
    const result=await inspectLocalStorage(dir);
    expect(result.state).toBe("unavailable");
    expect(result.totals).toBeNull();
  });

  it("rejects viewer/operator BEFORE accessing the storage-root callback",async()=>{
    const storageRoot=vi.fn(()=>{throw new Error("unauthorized filesystem touch");});
    const requireAdmin=vi.fn(()=>undefined);
    const send=vi.fn();
    const ctx={requireAdmin,storageRoot} as unknown as OperationsReadPorts;
    const reply={send,type:vi.fn(),status:vi.fn()};
    await createReadStorageHandler(ctx)({} as never,reply as never);
    expect(requireAdmin).toHaveBeenCalledOnce();
    expect(storageRoot).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.skipIf(!linux)("Admin sees explicitly unavailable, not zero when configured root is missing",async()=>{
    const auth={user:{role:"admin",tenant:"default",username:"admin"}} as never;
    const reply={type:vi.fn().mockReturnThis(),send:vi.fn().mockReturnThis()};
    const ctx={
      requireAdmin:()=>auth,
      storageRoot:()=>"/does-not-exist-cq07a-admin",
      page:(_auth:unknown,_title:string,_active:string,body:string)=>body,
    } as unknown as OperationsReadPorts;
    await createReadStorageHandler(ctx)({} as never,reply as never);
    const html=String(reply.send.mock.calls[0]?.[0]);
    expect(html).toContain("不可用（未知）");
    expect(html).toContain("未获得可信总量");
    expect(html).not.toContain("总占用");
    expect(reply.type).toHaveBeenCalledWith("text/html");
  });
});
