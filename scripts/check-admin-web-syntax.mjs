#!/usr/bin/env node
/**
 * Source-only syntax preflight before launching expensive Woodpecker checks.
 * Run with Node >=24 after pnpm install --frozen-lockfile, on exact candidate HEAD.
 */
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const ts = require("typescript");
const errors = [];
const sources = new Set();
function scan(dir, accept) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes:true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) scan(path, accept);
    else if (entry.isFile() && accept(path)) sources.add(path);
  }
}
scan(join(root,"packages/admin-web/src"),f=>/\.tsx?$/.test(f));
scan(join(root,"packages/admin-web/test"),f=>/\.tsx?$/.test(f));
scan(join(root,"packages/admin/src/routes"),f=>/admin-web[^/]*\.ts$/.test(f));
scan(join(root,"packages/admin/test"),f=>/admin-web[^/]*\.test\.ts$/.test(f));
for (const rel of [
  "packages/admin/src/server.ts",
  "packages/admin/src/server-context.ts",
  "packages/admin/src/routes/auth-routes.ts",
  "packages/admin/src/routes/settings-routes.ts",
  "packages/admin/src/auth-policy.ts",
  "packages/admin/src/services/submit-defaults.ts",
  "packages/admin/src/services/lease-projection.ts",
]) {
  const full=join(root,rel);
  if(existsSync(full))sources.add(full);
}
if (!sources.size) errors.push("No Admin-Web sources found: cannot qualify empty input");
const servePath=join(root,"packages/admin-web/scripts/serve.mjs");
const serve=existsSync(servePath)?readFileSync(servePath,"utf8"):"";
const routes=new Map();
for(const file of [...sources].sort()) {
  const rel=relative(root,file).replaceAll("\\","/");
  const code=readFileSync(file,"utf8");
  const ast=ts.createSourceFile(rel,code,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
  for(const diagnostic of ast.parseDiagnostics) {
    const loc=ast.getLineAndCharacterOfPosition(diagnostic.start??0);
    errors.push(rel+":"+(loc.line+1)+":"+(loc.character+1)+" TS"+diagnostic.code+" "+ts.flattenDiagnosticMessageText(diagnostic.messageText," "));
  }
  if(rel.startsWith("packages/admin-web/src/")) {
    for(const match of code.matchAll(/\bfrom\s+["']\.\/([a-z0-9-]+)\.js["']/g)) {
      const stem=match[1];
      if(!existsSync(join(dirname(file),stem+".ts"))&&!existsSync(join(dirname(file),stem+".tsx")))
        errors.push(rel+": missing local module "+stem+".js");
      if(!serve.includes('"/'+stem+'.js": "text/javascript; charset=utf-8"'))
        errors.push(rel+": standalone static server does not serve /"+stem+".js");
    }
  }
  if(/^packages\/admin\/src\/routes\/admin-web[^/]*\.ts$/.test(rel)) {
    for(const match of code.matchAll(/\bapp\.(get|post|put|delete|patch)\(\s*["'](\/api\/v2\/admin\/[^"']+)["']/g)) {
      const key=match[1]+" "+match[2];
      if(routes.has(key))errors.push(rel+": duplicate route "+key+" (also "+routes.get(key)+")");
      routes.set(key,rel);
    }
  }
}
for(const rel of ["packages/admin-web/scripts/build.mjs","packages/admin-web/scripts/serve.mjs"]) {
  const file=join(root,rel);
  if(!existsSync(file)) { errors.push("Missing "+rel); continue; }
  try{execFileSync(process.execPath,["--check",file],{stdio:"pipe"});}
  catch(e){errors.push(rel+": node --check: "+String(e.stderr??e.message).slice(0,1200));}
}
console.log("ADMIN_WEB_PRECI_SYNTAX HEAD="+(process.env.CI_COMMIT_SHA??"local")+" TypeScript="+ts.version+" files="+sources.size+" routes="+routes.size);
if(errors.length){console.error(errors.join("\n"));process.exitCode=1;}
else console.log("ADMIN_WEB_PRECI_SYNTAX=PASS");
