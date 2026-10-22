import test from "node:test";
import assert from "node:assert/strict";
import {summarizeInventory} from "./cq10-source-quality.mjs";

const observed=(files)=>{
  const total=(field)=>files.reduce((n,x)=>n+x[field],0);
  return {schema:"runx/cq00/source-inventory-v1",files,
    total_files:files.length,total_text_lines:total("lines"),
    total_branch_sites:total("branchSites"),total_functions:total("functions")};
};
test("CQ10 reports real CQ00 AST branchSites as NOT cyclomatic with no synthetic baseline",()=>{
  const current=observed([{path:"packages/admin/src/a.ts",lines:30,branchSites:2,functions:1},
    {path:"packages/control-plane/src/b.ts",lines:20,branchSites:5,functions:2}]);
  const report=summarizeInventory(current);
  assert.equal(report.schema,"runx/cq10/source-quality-v1");
  assert.match(report.metric,/NOT cyclomatic/);
  assert.equal(report.final.file_count,2);
  assert.equal(report.final.branchSites,7);
  assert.equal(report.baseline.state,"NOT_RUN_NO_BASELINE_FILE");
  assert.deepEqual(report.source_changes,[]);
  assert.equal(report.semantic_responsibility_movement,
    "NOT_DEDUCIBLE_FROM_LINES_OR_AST_COUNTS");
});
test("CQ10 computes only descriptive source metrics on provided baseline",()=>{
  const before=observed([{path:"packages/admin/src/a.ts",lines:30,branchSites:10,functions:1}]);
  const after=observed([{path:"packages/admin/src/a.ts",lines:20,branchSites:4,functions:1},
    {path:"packages/admin/src/b.ts",lines:5,branchSites:0,functions:0}]);
  const report=summarizeInventory(after,before);
  assert.equal(report.baseline.state,"PROVIDED_EXACT_SOURCE");
  assert.deepEqual(report.source_changes.map(x=>[x.path,x.status]),[
    ["packages/admin/src/a.ts","present"],["packages/admin/src/b.ts","added"]]);
  assert.equal(report.source_changes[0].branchSites_before,10);
  assert.equal(report.source_changes[0].branchSites_after,4);
});
test("CQ10 rejects invented or incorrect source-inventory schema",()=>{
  assert.throws(()=>summarizeInventory({schema:"other",files:[]}),/FINAL_INVENTORY/);
  assert.throws(()=>summarizeInventory(observed([]),{schema:"other",files:[]}),/BASELINE_INVENTORY/);
});
