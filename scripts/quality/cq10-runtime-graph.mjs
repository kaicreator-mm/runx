#!/usr/bin/env node
/**
 * CQ10 runtime ESM dependency graph for TS sources, separate from the CQ00
 * source-inventory import_edges (which include erased type-only imports).
 * This is a static *potential* runtime graph, not proof of module execution.
 * Unknown dynamic/alias imports are reported, never silently erased.
 */
import ts from "typescript";
import {readdir, readFile} from "node:fs/promises";
import {resolve, relative, dirname, join, sep, extname} from "node:path";
import {fileURLToPath} from "node:url";
const ownRoot=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const normalized=(x)=>x.split(sep).join("/");
async function walk(dir,out) {
  let entries;
  try {entries=await readdir(dir,{withFileTypes:true});}
  catch (e) {if(e?.code==="ENOENT")return;throw e;}
  for(const ent of entries.sort((a,b)=>a.name.localeCompare(b.name))) {
    const file=join(dir,ent.name);
    if(ent.isDirectory())await walk(file,out);
    else if(ent.isFile() && /\.(?:ts|tsx|mts|cts|js|mjs)$/.test(ent.name)
      && !ent.name.endsWith(".d.ts"))out.push(file);
  }
}
async function sourceFiles(root) {
  const packages=resolve(root,"packages");
  const list=[];
  for(const entry of (await readdir(packages,{withFileTypes:true}))
      .filter(x=>x.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name)))
    await walk(join(packages,entry.name,"src"),list);
  return list.sort();
}
function hasValueImport(clause) {
  if(!clause || clause.isTypeOnly)return false;
  if(clause.name)return true;
  const binds=clause.namedBindings;
  if(!binds)return false;  // bare `import "./side-effect.ts"` has no clause
  if(ts.isNamespaceImport(binds))return true;
  return binds.elements.some(x=>!x.isTypeOnly);
}
function hasValueReexport(declaration) {
  if(declaration.isTypeOnly)return false;
  const clause=declaration.exportClause;
  if(!clause || ts.isNamespaceExport(clause))return true;
  if(ts.isNamedExports(clause))return clause.elements.some(x=>!x.isTypeOnly);
  return true;
}
function candidateFiles(source,spec) {
  const target=resolve(dirname(source),spec);
  const extension=extname(target);
  const stems=extension? [target]:[target,target+".ts",target+".tsx",target+".js",target+".mjs"];
  if(extension===".js")stems.push(target.slice(0,-3)+".ts",target.slice(0,-3)+".tsx");
  if(extension===".mjs")stems.push(target.slice(0,-4)+".mts",target.slice(0,-4)+".ts");
  if(extension===".cjs")stems.push(target.slice(0,-4)+".cts");
  if(!extension)stems.push(join(target,"index.ts"),join(target,"index.tsx"),join(target,"index.js"));
  return [...new Set(stems)];
}
export function stronglyConnectedCycles(nodes,edges) {
  const adj=new Map(nodes.map(x=>[x,[]]));
  for(const {from,to} of edges)if(adj.has(from)&&adj.has(to))adj.get(from).push(to);
  for(const targets of adj.values())targets.sort();
  let index=0;
  const indexOf=new Map(),low=new Map(),stack=[],onstack=new Set(),components=[];
  function dfs(v) {
    indexOf.set(v,index);low.set(v,index++);stack.push(v);onstack.add(v);
    for(const w of adj.get(v)) {
      if(!indexOf.has(w)){dfs(w);low.set(v,Math.min(low.get(v),low.get(w)));}
      else if(onstack.has(w))low.set(v,Math.min(low.get(v),indexOf.get(w)));
    }
    if(low.get(v)===indexOf.get(v)){
      const scc=[];let w;
      do{w=stack.pop();onstack.delete(w);scc.push(w);}while(w!==v);
      scc.sort();
      if(scc.length>1 || adj.get(v).includes(v))components.push(scc);
    }
  }
  for(const node of nodes)if(!indexOf.has(node))dfs(node);
  return components.sort((a,b)=>a[0].localeCompare(b[0]));
}
export async function inspectRuntimeEsmGraph(root=ownRoot) {
  const rootAbs=resolve(root),files=await sourceFiles(rootAbs),set=new Set(files);
  const nodes=files.map(x=>normalized(relative(rootAbs,x)));
  const edges=[],unknown=[];
  for(let i=0;i<files.length;i++){
    const file=files[i],from=nodes[i],text=await readFile(file,"utf8");
    const sf=ts.createSourceFile(from,text,ts.ScriptTarget.Latest,true,
      file.endsWith(".tsx")?ts.ScriptKind.TSX:ts.ScriptKind.TS);
    const found=[];
    function visit(n) {
      if(ts.isImportDeclaration(n)&&ts.isStringLiteral(n.moduleSpecifier)) {
        if(!n.importClause || hasValueImport(n.importClause))
          found.push({spec:n.moduleSpecifier.text,kind:"import"});
      } else if(ts.isExportDeclaration(n)&&n.moduleSpecifier&&
          ts.isStringLiteral(n.moduleSpecifier)&&hasValueReexport(n)) {
        found.push({spec:n.moduleSpecifier.text,kind:"reexport"});
      } else if(ts.isCallExpression(n) && (n.expression.kind===ts.SyntaxKind.ImportKeyword
             || (ts.isIdentifier(n.expression)&&n.expression.text==="require"))) {
        unknown.push({from,kind:n.expression.kind===ts.SyntaxKind.ImportKeyword?"dynamic-import":"require"});
      }
      ts.forEachChild(n,visit);
    }
    visit(sf);
    for(const {spec,kind} of found){
      if(!spec.startsWith(".")){
        // A package-alias import may resolve into another local package.
        unknown.push({from,kind:"alias-or-external",specifier:spec});
        continue;
      }
      const to=candidateFiles(file,spec).find(x=>set.has(x));
      if(!to){unknown.push({from,kind:"unresolved-relative",specifier:spec});continue;}
      edges.push({from,to:normalized(relative(rootAbs,to)),kind});
    }
  }
  edges.sort((a,b)=>a.from.localeCompare(b.from)||a.to.localeCompare(b.to)||a.kind.localeCompare(b.kind));
  unknown.sort((a,b)=>a.from.localeCompare(b.from)||a.kind.localeCompare(b.kind)||
    (a.specifier??"").localeCompare(b.specifier??""));
  return {
    schema:"runx/cq10/runtime-esm-graph-v1",
    fidelity:"STATIC_RUNTIME_POTENTIAL_NOT_EXECUTED",
    source_semantics:"type-only erased, value import/reexport included, dynamic/alias UNKNOWN",
    node_count:nodes.length, edge_count:edges.length,
    cycles:stronglyConnectedCycles(nodes,edges),unknown,edges,
    completeness:unknown.length?"PARTIAL_UNKNOWN":"STATIC_RESOLUTION_COMPLETE",
  };
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const i=process.argv.indexOf("--root");
  const root=i<0?ownRoot:resolve(process.argv[i+1]??"");
  process.stdout.write(JSON.stringify(await inspectRuntimeEsmGraph(root),null,2)+"\n");
}
