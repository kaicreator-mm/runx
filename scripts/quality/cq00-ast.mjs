#!/usr/bin/env node
/**
 * CQ00 source inventory: counts only direct branch sites of each function.
 * It is NOT cyclomatic complexity, runtime coverage, or source qualification.
 * Requires the repository's pinned workspace TypeScript; no dependency installs.
 *
 * node scripts/quality/cq00-ast.mjs [--root path] [--output path]
 */
import ts from "typescript";
import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve, relative, join, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ownRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const isFunction = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) ||
  ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);
const branchSite = (n) => ts.isIfStatement(n) || ts.isForStatement(n) ||
  ts.isForInStatement(n) || ts.isForOfStatement(n) || ts.isWhileStatement(n) ||
  ts.isDoStatement(n) || ts.isCaseClause(n) || ts.isDefaultClause(n) ||
  ts.isCatchClause(n) || ts.isConditionalExpression(n);

export function measureBranches(rootFunction) {
  let sites = 0;
  function visit(node) {
    if (node !== rootFunction && isFunction(node)) return;
    if (branchSite(node)) sites++;
    ts.forEachChild(node, visit);
  }
  visit(rootFunction);
  return sites;
}
async function walk(dir, out) {
  for (const ent of (await readdir(dir, { withFileTypes: true })).sort((a,b)=>a.name.localeCompare(b.name))) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) await walk(p, out);
    else if (ent.isFile() && p.endsWith(".ts") && !p.endsWith(".d.ts")) out.push(p);
  }
}
function nodeName(n, sf) {
  if (n.name?.getText) return n.name.getText(sf);
  const parent = n.parent;
  if (parent && ts.isVariableDeclaration(parent) && parent.name) return parent.name.getText(sf);
  return "<anonymous>";
}
export async function inventory(root = ownRoot) {
  const packages = resolve(root, "packages");
  const dirs = (await readdir(packages, { withFileTypes: true })).filter(x=>x.isDirectory());
  const files = [];
  for (const dir of dirs) {
    try { await walk(join(packages, dir.name, "src"), files); }
    catch (err) { if (err?.code !== "ENOENT") throw err; }
  }
  files.sort();
  const report = { schema:"runx/cq00/source-inventory-v1",
    algorithm:"typescript-ast/direct-branchSites-v1",
    branch_definition:"if, for, for-in, for-of, while, do, case/default, catch, ternary; exclude nested functions; exclude &&/||",
    not_cyclomatic_complexity:true, files:[], total_files:0, total_text_lines:0,
    total_functions:0, total_branch_sites:0, import_edges:[] };
  for (const absolute of files) {
    const rel=relative(root,absolute).split(sep).join("/");
    const text=await readFile(absolute,"utf8");
    const sf=ts.createSourceFile(rel,text,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
    const functions=[];
    const imports=[];
    function visit(n) {
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier))
        imports.push(n.moduleSpecifier.text);
      if (isFunction(n)) {
        const pos=sf.getLineAndCharacterOfPosition(n.getStart(sf));
        functions.push({name:nodeName(n,sf),line:pos.line+1,
          branchSites:measureBranches(n)});
      }
      ts.forEachChild(n,visit);
    }
    visit(sf);
    functions.sort((a,b)=>a.line-b.line||a.name.localeCompare(b.name));
    const branches=functions.reduce((s,f)=>s+f.branchSites,0);
    const lines=text.split(/\r?\n/).length;
    report.files.push({path:rel, lines, functions:functions.length, branchSites:branches,
      hotspots:[...functions].sort((a,b)=>b.branchSites-a.branchSites||a.line-b.line).slice(0,8)});
    report.total_text_lines+=lines;
    report.total_functions+=functions.length;
    report.total_branch_sites+=branches;
    for (const to of [...new Set(imports)].sort()) report.import_edges.push({from:rel,to});
  }
  report.total_files=report.files.length;
  report.import_edges.sort((a,b)=>a.from.localeCompare(b.from)||a.to.localeCompare(b.to));
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg=(s)=>{const i=process.argv.indexOf(s);return i<0?null:process.argv[i+1];};
  const root=resolve(arg("--root")||ownRoot);
  const output=arg("--output");
  if (output && !resolve(output).startsWith(resolve(root,"verify/v0.6.1-baseline")+sep))
    throw Error("output MUST be within verify/v0.6.1-baseline/; avoid writing to product source");
  const data=await inventory(root);
  const json=JSON.stringify(data,null,2)+"\n";
  if (output) {await mkdir(dirname(resolve(output)),{recursive:true});await writeFile(resolve(output),json);}
  else process.stdout.write(json);
}
