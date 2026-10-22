import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {inspectRuntimeEsmGraph,stronglyConnectedCycles} from "./cq10-runtime-graph.mjs";

function fixture(sources){
  const root=mkdtempSync(join(tmpdir(),"runx-cq10-esm-"));
  const src=join(root,"packages","demo","src");
  mkdirSync(src,{recursive:true});
  for(const [name,content] of Object.entries(sources))
    writeFileSync(join(src,name),content);
  return {root,close:()=>rmSync(root,{recursive:true,force:true})};
}
test("CQ10 ignores erased import type/inline type and export type",async()=>{
  const f=fixture({
    "a.ts":'import type { B } from "./b.ts"; export type {B}; export {type B} from "./b.ts"; export const a=1;',
    "b.ts":'import { a } from "./a.ts"; export type B = number; export const b=a;',
  });
  try{
    const g=await inspectRuntimeEsmGraph(f.root);
    assert.equal(g.schema,"runx/cq10/runtime-esm-graph-v1");
    assert.equal(g.node_count,2);
    assert.equal(g.edge_count,1);
    assert.equal(g.cycles.length,0);
    assert.equal(g.unknown.length,0);
    assert.equal(g.completeness,"STATIC_RESOLUTION_COMPLETE");
    assert.deepEqual(g.edges.map(x=>[x.from,x.to]),
      [["packages/demo/src/b.ts","packages/demo/src/a.ts"]]);
  }finally{f.close();}
});
test("CQ10 recognizes value reexport ESM cycle and stable SCC members",async()=>{
  const f=fixture({
    "a.ts":'export {b} from "./b.ts";',
    "b.ts":'import {a} from "./c.ts"; export const b=1;',
    "c.ts":'import {b} from "./b.ts"; export const a=b;',
  });
  try{
    const g=await inspectRuntimeEsmGraph(f.root);
    assert.deepEqual(g.cycles,[["packages/demo/src/b.ts","packages/demo/src/c.ts"]]);
    assert.equal(g.edges.some(x=>x.kind==="reexport"),true);
  }finally{f.close();}
});
test("CQ10 dynamic/require/alias/unresolved relative are UNKNOWN not acyclic proof",async()=>{
  const f=fixture({
    "a.ts":'import { v } from "@internal/runtime"; export const load=()=>import("./b.ts");',
    "b.ts":'import "./missing.ts"; const x=require("./legacy.ts"); export const b=1;',
  });
  try{
    const g=await inspectRuntimeEsmGraph(f.root);
    assert.equal(g.completeness,"PARTIAL_UNKNOWN");
    assert.deepEqual(g.unknown.map(x=>x.kind).sort(),[
      "alias-or-external","dynamic-import","require","unresolved-relative",
    ]);
    assert.deepEqual(g.cycles,[]);
  }finally{f.close();}
});
test("CQ10 SCC handles explicit self-cycle deterministically",()=>{
  const nodes=["a.ts","b.ts","c.ts"];
  const edges=[{from:"b.ts",to:"a.ts"},{from:"a.ts",to:"a.ts"},{from:"c.ts",to:"b.ts"}];
  assert.deepEqual(stronglyConnectedCycles(nodes,edges),[["a.ts"]]);
});
