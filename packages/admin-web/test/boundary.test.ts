import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe,expect,it } from "vitest";

const root=fileURLToPath(new URL("../",import.meta.url));
function allFiles(dir:string):string[] {
  return readdirSync(dir,{withFileTypes:true}).flatMap(entry=>
    entry.isDirectory()?allFiles(join(dir,entry.name)):entry.isFile()?[join(dir,entry.name)]:[]);
}
describe("Admin-Web physically separate frontend",()=>{
  it("never imports legacy SSR, CP, AdminStore, secret/Node execution modules",()=>{
    for(const file of allFiles(join(root,"src")).filter(f=>f.endsWith(".ts"))){
      const source=readFileSync(file,"utf8");
      expect(source,file).not.toMatch(/from\s*["'][^"']*(?:packages\/admin|\.\.\/\.\.\/admin|cp-client|auth-policy|server\.ts|pages\.ts|node:)/);
      expect(source,file).not.toMatch(/fetch\s*\(\s*["']https?:\/\//);
    }
  });
  it("serves every transpiled relative browser module through the static allowlist",()=>{
    const server=readFileSync(join(root,"scripts","serve.mjs"),"utf8");
    for(const file of allFiles(join(root,"src")).filter(p=>p.endsWith(".ts"))) {
      const src=readFileSync(file,"utf8");
      for(const match of src.matchAll(/from\s+["']\.\/([a-z0-9-]+\.js)["']/g)){
        expect(server, `${file} imports ${match[1]} which must be served as a JS module`)
          .toContain(`"/${match[1]}": "text/javascript; charset=utf-8"`);
      }
    }
  });
  it("forwards the immediate proxy peer and HTTP scheme through the loopback backend trust boundary",()=>{
    const server=readFileSync(join(root,"scripts","serve.mjs"),"utf8");
    const backend=readFileSync(join(root,"..","admin","src","server.ts"),"utf8");
    expect(server).toContain('"x-forwarded-for": req.socket.remoteAddress');
    expect(server).toContain('"x-forwarded-proto": req.socket.encrypted ? "https" : "http"');
    expect(backend).toContain('trustProxy: ["127.0.0.1", "::1", "::ffff:127.0.0.1"]'); // SEP05: loopback trust is unconditional in the single-UI composition
  });
  it("uses one modern browser entry and never loads old Admin HTML JS",()=>{
    const html=readFileSync(join(root,"public","index.html"),"utf8");
    expect(html).toContain('type="module" src="/main.js"');
    expect(html).not.toContain("CLIENT_JS");
    expect(html).not.toContain("ECF Admin");
    expect(html).not.toContain('"src="/legacy');
  });
});
